import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  BusinessProfile,
  Product,
  Invoice,
  Customer,
  Supplier,
  KhataTransaction,
  Expense,
  Purchase,
  AuditLog,
  LanguageCode,
  BusinessTypeId
} from '../types';
import { BUSINESS_TYPES } from '../config/businessTypes';
import { useOnlineStatus } from '../hooks/usePWAInstall';
import { t } from '../i18n/translations';
import {
  apiFetch,
  ensureBusinessSession,
  getStoredBusinessSession,
  onPinRequired,
  verifyPinAndIssueSession,
} from '../services/apiClient';
import {
  enqueueSyncOperation,
  flushSyncQueue,
  getSyncStatusSummary,
  loadAllStateFromIndexedDb,
  resolveSyncConflict,
  saveCollectionToIndexedDb,
  saveProfileToIndexedDb,
  STORE_NAMES,
  subscribeSyncStatus,
  SyncStatusSummary,
} from '../services/offlineDb';

export type ActiveView = 
  | 'dashboard'
  | 'billing'
  | 'khata'
  | 'purchases'
  | 'products'
  | 'expenses'
  | 'reports'
  | 'landing'
  | 'business_office'
  | 'settings'
  | 'admin';

export interface PendingPOSSale {
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  items: Array<{
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    unit: string;
    total: number;
  }>;
  notes?: string;
}

interface BusinessContextType {
  profile: BusinessProfile;
  updateProfile: (updates: Partial<BusinessProfile>) => void;
  currentLanguage: LanguageCode;
  t: (key: string, lang?: LanguageCode) => string;
  products: Product[];
  addProduct: (product: Omit<Product, 'id' | 'createdAt' | 'updatedAt'>) => Product;
  updateProduct: (id: string, updates: Partial<Product>) => void;
  deleteProduct: (id: string) => void;
  adjustStock: (id: string, delta: number, reason: string) => void;
  invoices: Invoice[];
  createInvoice: (invoiceData: Omit<Invoice, 'id' | 'invoiceNumber' | 'createdAt'>) => Invoice;
  customers: Customer[];
  addCustomer: (customer: Omit<Customer, 'id' | 'createdAt' | 'currentBalance'>) => Customer;
  updateCustomer: (id: string, updates: Partial<Customer>) => void;
  suppliers: Supplier[];
  addSupplier: (supplier: Omit<Supplier, 'id' | 'createdAt' | 'payableBalance'>) => Supplier;
  updateSupplier: (id: string, updates: Partial<Supplier>) => void;
  khataTransactions: KhataTransaction[];
  recordKhataTransaction: (
    partyType: 'customer' | 'supplier',
    partyId: string,
    partyName: string,
    type: 'credit_given' | 'payment_received' | 'purchase_credit' | 'payment_made',
    amount: number,
    notes?: string
  ) => void;
  expenses: Expense[];
  addExpense: (expense: Omit<Expense, 'id'>) => void;
  deleteExpense: (id: string) => void;
  purchases: Purchase[];
  addPurchase: (purchase: Omit<Purchase, 'id'>) => void;
  auditLogs: AuditLog[];
  activeView: ActiveView;
  setActiveView: (view: ActiveView) => void;
  pendingPOSSale: PendingPOSSale | null;
  setPendingPOSSale: (sale: PendingPOSSale | null) => void;
  isAIMunshiOpen: boolean;
  setIsAIMunshiOpen: (open: boolean) => void;
  aiMunshiUnreadAlertCount: number;
  refreshAIMunshiUnreadAlertCount: () => Promise<void>;
  isCameraOpen: boolean;
  setIsCameraOpen: (open: boolean) => void;
  cameraMode: 'product_photo' | 'scan_barcode' | 'scan_receipt' | 'batch_parchis';
  setCameraMode: (mode: 'product_photo' | 'scan_barcode' | 'scan_receipt' | 'batch_parchis') => void;
  onCameraCaptureCallback: ((data: string) => void) | null;
  setOnCameraCaptureCallback: (cb: ((data: string) => void) | null) => void;
  isOnboardingOpen: boolean;
  setIsOnboardingOpen: (open: boolean) => void;
  isOnline: boolean;
  syncStatus: SyncStatusSummary;
  triggerSyncNow: () => Promise<void>;
  resolveSyncConflictItem: (conflictId: string, action: 'retry' | 'discard') => Promise<void>;
  pinPromptBusinessId: string | null;
  submitShopPinUnlock: (pin: string) => Promise<{ success: boolean; error?: string }>;
  dismissShopPinPrompt: () => void;
  resetToSampleData: (bType?: BusinessTypeId) => void;
  resetToDefaults: () => void;
  resetToCleanData: (bType?: BusinessTypeId) => void;
  loadInitialData: () => Promise<void>;
}

const defaultProfile: BusinessProfile = {
  id: 'biz_default_01',
  businessName: 'مدینہ کریانہ اسٹور',
  businessType: 'kiryana',
  ownerName: 'دوکاندار',
  phone: '0300-1234567',
  email: '',
  address: 'مین بازار، پاکستان',
  country: 'Pakistan',
  currency: 'PKR',
  preferredLanguage: 'ur',
  themeColor: '#0a5e54',
  createdAt: new Date().toISOString(),
  subscription: {
    status: 'trial',
    trialEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    plan: 'monthly_700',
    pricePkr: 700,
  },
  rewards: {
    points: 0,
    activityScore: 0,
    rank: 'Member',
    monthlyBonusPkr: 0,
  },
};

// Clean initial states: all accounts start with ZERO financial records
const initialSampleProducts: Product[] = [];
const initialCustomers: Customer[] = [];
const initialSuppliers: Supplier[] = [];
const initialKhataTransactions: KhataTransaction[] = [];
const initialInvoices: Invoice[] = [];
const initialExpenses: Expense[] = [];
const initialAuditLogs: AuditLog[] = [];

// Automatic one-time cleanup of legacy demo money/records from browser cache
const PURGE_DEMO_FLAG = 'asanibiz_demo_cleaned_v4';
const checkAndPurgeDemoData = () => {
  try {
    const isCleaned = localStorage.getItem(PURGE_DEMO_FLAG);
    if (!isCleaned) {
      const savedProducts = localStorage.getItem('asanibiz_products');
      if (savedProducts && (savedProducts.includes('prod_1') || savedProducts.includes('Dal Chana'))) {
        localStorage.removeItem('asanibiz_products');
      }
      const savedCustomers = localStorage.getItem('asanibiz_customers');
      if (savedCustomers && (savedCustomers.includes('cust_1') || savedCustomers.includes('Ahmed Raza'))) {
        localStorage.removeItem('asanibiz_customers');
      }
      const savedSuppliers = localStorage.getItem('asanibiz_suppliers');
      if (savedSuppliers && (savedSuppliers.includes('supp_1') || savedSuppliers.includes('Al-Madina Wholesale'))) {
        localStorage.removeItem('asanibiz_suppliers');
      }
      const savedInvoices = localStorage.getItem('asanibiz_invoices');
      if (savedInvoices && (savedInvoices.includes('inv_1') || savedInvoices.includes('INV-1001'))) {
        localStorage.removeItem('asanibiz_invoices');
      }
      const savedKhata = localStorage.getItem('asanibiz_khata');
      if (savedKhata && (savedKhata.includes('kh_1') || savedKhata.includes('3200'))) {
        localStorage.removeItem('asanibiz_khata');
      }
      const savedExpenses = localStorage.getItem('asanibiz_expenses');
      if (savedExpenses && (savedExpenses.includes('exp_1') || savedExpenses.includes('3200'))) {
        localStorage.removeItem('asanibiz_expenses');
      }
      localStorage.setItem(PURGE_DEMO_FLAG, 'true');
    }
  } catch (e) {
    // Ignore storage check issues
  }
};
checkAndPurgeDemoData();

const BusinessContext = createContext<BusinessContextType | undefined>(undefined);

export const BusinessProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const isOnline = useOnlineStatus();

  // Load from localStorage or defaults
  const [profile, setProfile] = useState<BusinessProfile>(() => {
    const saved = localStorage.getItem('asanibiz_profile');
    return saved ? JSON.parse(saved) : defaultProfile;
  });

  const [products, setProducts] = useState<Product[]>(() => {
    const saved = localStorage.getItem('asanibiz_products');
    return saved ? JSON.parse(saved) : initialSampleProducts;
  });

  const [invoices, setInvoices] = useState<Invoice[]>(() => {
    const saved = localStorage.getItem('asanibiz_invoices');
    return saved ? JSON.parse(saved) : initialInvoices;
  });

  const [customers, setCustomers] = useState<Customer[]>(() => {
    const saved = localStorage.getItem('asanibiz_customers');
    return saved ? JSON.parse(saved) : initialCustomers;
  });

  const [suppliers, setSuppliers] = useState<Supplier[]>(() => {
    const saved = localStorage.getItem('asanibiz_suppliers');
    return saved ? JSON.parse(saved) : initialSuppliers;
  });

  const [khataTransactions, setKhataTransactions] = useState<KhataTransaction[]>(() => {
    const saved = localStorage.getItem('asanibiz_khata');
    return saved ? JSON.parse(saved) : initialKhataTransactions;
  });

  const [expenses, setExpenses] = useState<Expense[]>(() => {
    const saved = localStorage.getItem('asanibiz_expenses');
    return saved ? JSON.parse(saved) : initialExpenses;
  });

  const [purchases, setPurchases] = useState<Purchase[]>(() => {
    const saved = localStorage.getItem('asanibiz_purchases');
    return saved ? JSON.parse(saved) : [];
  });

  const [auditLogs, setAuditLogs] = useState<AuditLog[]>(() => {
    const saved = localStorage.getItem('asanibiz_audit');
    return saved ? JSON.parse(saved) : initialAuditLogs;
  });

  // Navigation and UI state
  const [activeView, setActiveView] = useState<ActiveView>(() => {
    if (typeof window !== 'undefined' && window.location.search) {
      const params = new URLSearchParams(window.location.search);
      const v = (params.get('view') || params.get('page')) as ActiveView;
      if (v && ['landing', 'dashboard', 'billing', 'khata', 'purchases', 'products', 'expenses', 'reports', 'settings', 'admin'].includes(v)) {
        return v;
      }
    }
    return 'dashboard';
  });
  const [pendingPOSSale, setPendingPOSSale] = useState<PendingPOSSale | null>(null);
  const [isAIMunshiOpen, setIsAIMunshiOpen] = useState(false);
  const [aiMunshiUnreadAlertCount, setAiMunshiUnreadAlertCount] = useState(0);

  const refreshAIMunshiUnreadAlertCount = useCallback(async () => {
    if (!isOnline || !profile.id) { setAiMunshiUnreadAlertCount(0); return; }
    if (!getStoredBusinessSession(profile.id)) return;
    try {
      const response = await apiFetch('/api/ai-munshi/notifications', { method: 'GET', businessId: profile.id });
      if (!response.ok) return;
      const data = await response.json();
      setAiMunshiUnreadAlertCount(Math.max(0, Number(data.unreadCount || 0)));
    } catch { /* Preserve the last known unread count during network or PIN interruptions. */ }
  }, [isOnline, profile.id]);

  useEffect(() => {
    void refreshAIMunshiUnreadAlertCount();
    if (!isOnline) return;
    const intervalId = window.setInterval(() => { void refreshAIMunshiUnreadAlertCount(); }, 5 * 60 * 1000);
    return () => window.clearInterval(intervalId);
  }, [refreshAIMunshiUnreadAlertCount, isOnline]);
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [cameraMode, setCameraMode] = useState<'product_photo' | 'scan_barcode' | 'scan_receipt' | 'batch_parchis'>('scan_barcode');
  const [onCameraCaptureCallback, setOnCameraCaptureCallback] = useState<((data: string) => void) | null>(null);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(() => {
    return !localStorage.getItem('asanibiz_onboarded_completed');
  });
  const [syncStatus, setSyncStatus] = useState<SyncStatusSummary>({
    pendingCount: 0,
    conflictCount: 0,
    isSyncing: false,
    lastSyncedAt: null,
    queueItems: [],
    conflicts: [],
  });
  const [pinPromptBusinessId, setPinPromptBusinessId] = useState<string | null>(null);

  // Hydrate from IndexedDB on mount & migrate legacy localStorage once without losing data
  useEffect(() => {
    let active = true;
    loadAllStateFromIndexedDb()
      .then((loaded) => {
        if (!active || !loaded) return;
        if (loaded.profile) setProfile(loaded.profile);
        if (loaded.products.length > 0) setProducts(loaded.products);
        if (loaded.invoices.length > 0) setInvoices(loaded.invoices);
        if (loaded.customers.length > 0) setCustomers(loaded.customers);
        if (loaded.suppliers.length > 0) setSuppliers(loaded.suppliers);
        if (loaded.khataTransactions.length > 0) setKhataTransactions(loaded.khataTransactions);
        if (loaded.expenses.length > 0) setExpenses(loaded.expenses);
        if (loaded.purchases.length > 0) setPurchases(loaded.purchases);
        if (loaded.auditLogs.length > 0) setAuditLogs(loaded.auditLogs);
      })
      .catch(() => {});

    getSyncStatusSummary().then((s) => {
      if (active) setSyncStatus(s);
    });
    const unsubSync = subscribeSyncStatus((s) => {
      if (active) setSyncStatus(s);
    });
    const unsubPin = onPinRequired((bizId) => {
      if (active) setPinPromptBusinessId(bizId);
    });

    return () => {
      active = false;
      unsubSync();
      unsubPin();
    };
  }, []);

  // Sync to IndexedDB & local storage for offline durability
  useEffect(() => {
    localStorage.setItem('asanibiz_profile', JSON.stringify(profile));
    saveProfileToIndexedDb(profile).catch(() => {});
  }, [profile]);

  useEffect(() => {
    localStorage.setItem('asanibiz_products', JSON.stringify(products));
    saveCollectionToIndexedDb(STORE_NAMES.PRODUCTS, products).catch(() => {});
  }, [products]);

  useEffect(() => {
    localStorage.setItem('asanibiz_invoices', JSON.stringify(invoices));
    saveCollectionToIndexedDb(STORE_NAMES.INVOICES, invoices).catch(() => {});
  }, [invoices]);

  useEffect(() => {
    localStorage.setItem('asanibiz_customers', JSON.stringify(customers));
    saveCollectionToIndexedDb(STORE_NAMES.CUSTOMERS, customers).catch(() => {});
  }, [customers]);

  useEffect(() => {
    localStorage.setItem('asanibiz_suppliers', JSON.stringify(suppliers));
    saveCollectionToIndexedDb(STORE_NAMES.SUPPLIERS, suppliers).catch(() => {});
  }, [suppliers]);

  useEffect(() => {
    localStorage.setItem('asanibiz_khata', JSON.stringify(khataTransactions));
    saveCollectionToIndexedDb(STORE_NAMES.KHATA, khataTransactions).catch(() => {});
  }, [khataTransactions]);

  useEffect(() => {
    localStorage.setItem('asanibiz_expenses', JSON.stringify(expenses));
    saveCollectionToIndexedDb(STORE_NAMES.EXPENSES, expenses).catch(() => {});
  }, [expenses]);

  useEffect(() => {
    localStorage.setItem('asanibiz_purchases', JSON.stringify(purchases));
    saveCollectionToIndexedDb(STORE_NAMES.PURCHASES, purchases).catch(() => {});
  }, [purchases]);

  useEffect(() => {
    localStorage.setItem('asanibiz_audit', JSON.stringify(auditLogs));
    saveCollectionToIndexedDb(STORE_NAMES.AUDIT, auditLogs).catch(() => {});
  }, [auditLogs]);

  const getProfileHint = useCallback(
    () => ({
      name: profile.businessName,
      ownerName: profile.ownerName,
      phone: profile.phone,
      businessType: profile.businessType,
      preferredLanguage: profile.preferredLanguage,
    }),
    [profile.businessName, profile.ownerName, profile.phone, profile.businessType, profile.preferredLanguage]
  );

  const triggerSyncNow = useCallback(async () => {
    const bizId = profile.id || 'biz_default';
    await flushSyncQueue(bizId, getProfileHint());
  }, [profile.id, getProfileHint]);

  // Auto-flush offline queue & bootstrap authenticated session when coming online
  useEffect(() => {
    if (!isOnline) return;
    const bizId = profile.id || 'biz_default';
    ensureBusinessSession({
      businessId: bizId,
      ...getProfileHint(),
    })
      .then((res) => {
        if (res.ok) {
          flushSyncQueue(bizId, getProfileHint()).catch(() => {});
        }
      })
      .catch(() => {});
  }, [isOnline, profile.id, getProfileHint]);

  // Actions
  const logAction = useCallback((action: string, details: string) => {
    const newLog: AuditLog = {
      id: 'log_' + Date.now(),
      action,
      details,
      timestamp: new Date().toISOString(),
      user: profile.ownerName || 'Owner'
    };
    setAuditLogs(prev => [newLog, ...prev.slice(0, 100)]);
  }, [profile.ownerName]);

  const updateProfile = useCallback(
    (updates: Partial<BusinessProfile>) => {
      setProfile((prev) => {
        const next = { ...prev, ...updates };
        enqueueSyncOperation('profile', {
          name: next.businessName,
          businessType: next.businessType,
          ownerName: next.ownerName,
          phone: next.phone,
          address: next.address,
          preferredLanguage: next.preferredLanguage,
          logoUrl: next.logoUrl,
        })
          .then(() => {
            if (isOnline) flushSyncQueue(next.id || 'biz_default', getProfileHint()).catch(() => {});
          })
          .catch(() => {});
        return next;
      });
      logAction('UPDATE_PROFILE', `Updated business profile: ${Object.keys(updates).join(', ')}`);
    },
    [logAction, isOnline, getProfileHint]
  );

  const addProduct = useCallback(
    (productData: Omit<Product, 'id' | 'createdAt' | 'updatedAt'>) => {
      const newProduct: Product = {
        ...productData,
        id: 'prod_' + Date.now(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      setProducts((prev) => [newProduct, ...prev]);
      logAction('ADD_PRODUCT', `Added product "${newProduct.name}" (Qty: ${newProduct.quantity})`);
      enqueueSyncOperation(
        'product',
        {
          name: newProduct.name,
          categoryName: newProduct.category || 'General',
          sku: newProduct.sku,
          barcode: newProduct.barcode,
          purchasePricePkr: newProduct.purchasePrice,
          sellingPricePkr: newProduct.sellingPrice,
          initialStock: newProduct.quantity,
          lowStockThreshold: newProduct.lowStockThreshold,
          unit: newProduct.unit || 'unit',
          imageUrl: newProduct.imageUrl,
        },
        newProduct.id
      )
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
      return newProduct;
    },
    [logAction, isOnline, profile.id, getProfileHint]
  );

  const updateProduct = useCallback(
    (id: string, updates: Partial<Product>) => {
      setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, ...updates, updatedAt: new Date().toISOString() } : p)));
      logAction('UPDATE_PRODUCT', `Updated product ${id}`);
      enqueueSyncOperation('product_update', {
        id,
        updates: {
          name: updates.name,
          categoryName: updates.category,
          sku: updates.sku,
          barcode: updates.barcode,
          purchasePricePkr: updates.purchasePrice,
          sellingPricePkr: updates.sellingPrice,
          lowStockThreshold: updates.lowStockThreshold,
          unit: updates.unit,
          imageUrl: updates.imageUrl,
        },
      })
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
    },
    [logAction, isOnline, profile.id, getProfileHint]
  );

  const deleteProduct = useCallback((id: string) => {
    setProducts(prev => prev.filter(p => p.id !== id));
    logAction('DELETE_PRODUCT', `Deleted product ${id}`);
  }, [logAction]);

  const adjustStock = useCallback(
    (id: string, delta: number, reason: string) => {
      setProducts((prev) =>
        prev.map((p) => {
          if (p.id === id) {
            const nextQty = Math.max(0, p.quantity + delta);
            return { ...p, quantity: nextQty, updatedAt: new Date().toISOString() };
          }
          return p;
        })
      );
      logAction('ADJUST_STOCK', `Stock adjustment for ${id} by ${delta > 0 ? '+' + delta : delta} (${reason})`);
      enqueueSyncOperation('stock_adjust', { id, delta, reason })
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
    },
    [logAction, isOnline, profile.id, getProfileHint]
  );

  const addCustomer = useCallback(
    (custData: Omit<Customer, 'id' | 'createdAt' | 'currentBalance'>) => {
      const newCust: Customer = {
        ...custData,
        id: 'cust_' + Date.now(),
        currentBalance: custData.openingBalance || 0,
        createdAt: new Date().toISOString(),
      };
      setCustomers((prev) => [newCust, ...prev]);
      logAction('ADD_CUSTOMER', `Added customer "${newCust.name}" with opening balance ${newCust.openingBalance}`);
      enqueueSyncOperation(
        'customer',
        {
          name: newCust.name,
          phone: newCust.phone,
          address: newCust.address,
          creditLimit: newCust.creditLimit,
          notes: newCust.notes,
        },
        newCust.id
      )
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
      return newCust;
    },
    [logAction, isOnline, profile.id, getProfileHint]
  );

  const updateCustomer = useCallback((id: string, updates: Partial<Customer>) => {
    setCustomers(prev => prev.map(c => c.id === id ? { ...c, ...updates } : c));
  }, []);

  const addSupplier = useCallback(
    (suppData: Omit<Supplier, 'id' | 'createdAt' | 'payableBalance'>) => {
      const newSupp: Supplier = {
        ...suppData,
        id: 'supp_' + Date.now(),
        payableBalance: 0,
        createdAt: new Date().toISOString(),
      };
      setSuppliers((prev) => [newSupp, ...prev]);
      logAction('ADD_SUPPLIER', `Added supplier "${newSupp.name}"`);
      enqueueSyncOperation(
        'supplier',
        {
          name: newSupp.name,
          phone: newSupp.phone,
          address: newSupp.address,
          notes: newSupp.notes,
        },
        newSupp.id
      )
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
      return newSupp;
    },
    [logAction, isOnline, profile.id, getProfileHint]
  );

  const updateSupplier = useCallback((id: string, updates: Partial<Supplier>) => {
    setSuppliers(prev => prev.map(s => s.id === id ? { ...s, ...updates } : s));
  }, []);

  const recordKhataTransaction = useCallback((
    partyType: 'customer' | 'supplier',
    partyId: string,
    partyName: string,
    type: 'credit_given' | 'payment_received' | 'purchase_credit' | 'payment_made',
    amount: number,
    notes?: string
  ) => {
    if (partyType === 'customer') {
      setCustomers(prev => prev.map(c => {
        if (c.id === partyId) {
          const delta = (type === 'credit_given') ? amount : -amount;
          const newBal = c.currentBalance + delta;
          const tx: KhataTransaction = {
            id: 'kh_' + Date.now(),
            partyType: 'customer',
            partyId,
            partyName,
            type,
            amount,
            previousBalance: c.currentBalance,
            newBalance: newBal,
            date: new Date().toISOString(),
            notes: notes || (type === 'credit_given' ? 'Udhaar diya' : 'Wasooli mili')
          };
          setKhataTransactions(kPrev => [tx, ...kPrev]);
          return { ...c, currentBalance: newBal };
        }
        return c;
      }));
    } else {
      setSuppliers(prev => prev.map(s => {
        if (s.id === partyId) {
          const delta = (type === 'purchase_credit') ? amount : -amount;
          const newBal = s.payableBalance + delta;
          const tx: KhataTransaction = {
            id: 'kh_' + Date.now(),
            partyType: 'supplier',
            partyId,
            partyName,
            type,
            amount,
            previousBalance: s.payableBalance,
            newBalance: newBal,
            date: new Date().toISOString(),
            notes: notes || (type === 'purchase_credit' ? 'Khareedari udhaar' : 'Adaigi ki gayi')
          };
          setKhataTransactions(kPrev => [tx, ...kPrev]);
          return { ...s, payableBalance: newBal };
        }
        return s;
      }));
    }
    logAction('KHATA_TRANSACTION', `${partyType.toUpperCase()} ${partyName}: ${type} of Rs. ${amount}`);
    if (partyType === 'customer') {
      enqueueSyncOperation('customer_payment', {
        partyType,
        partyId,
        partyName,
        type,
        amountPkr: amount,
        notes,
      })
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
    } else if (type === 'payment_made') {
      enqueueSyncOperation('supplier_khata', {
        supplierId: partyId,
        supplierName: partyName,
        amount,
        paymentMethod: 'cash',
        notes,
      })
        .then(() => {
          if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
        })
        .catch(() => {});
    }
  }, [logAction, isOnline, profile.id, getProfileHint]);

  const createInvoice = useCallback((invoiceData: Omit<Invoice, 'id' | 'invoiceNumber' | 'createdAt'>) => {
    const invNumber = `INV-${1000 + invoices.length + 1}`;
    const newInvoice: Invoice = {
      ...invoiceData,
      id: 'inv_' + Date.now(),
      invoiceNumber: invNumber,
      createdAt: new Date().toISOString(),
    };

    // Deduct stock for items
    setProducts(prev => prev.map(p => {
      const match = invoiceData.items.find(item => item.productId === p.id);
      if (match) {
        return {
          ...p,
          quantity: Math.max(0, p.quantity - match.quantity),
          updatedAt: new Date().toISOString()
        };
      }
      return p;
    }));

    // If unpaid or partial and customer selected, add udhaar to customer khata
    const unpaidAmount = newInvoice.totalAmount - newInvoice.paidAmount;
    if (unpaidAmount > 0 && newInvoice.customerId) {
      recordKhataTransaction(
        'customer',
        newInvoice.customerId,
        newInvoice.customerName,
        'credit_given',
        unpaidAmount,
        `Invoice #${invNumber} baqaya udhaar`
      );
    }

    // Award activity score reward
    setProfile(p => ({
      ...p,
      rewards: {
        ...p.rewards,
        points: p.rewards.points + 50,
        activityScore: Math.min(100, p.rewards.activityScore + 1)
      }
    }));

    setInvoices(prev => [newInvoice, ...prev]);
    logAction('CREATE_INVOICE', `Created Invoice #${invNumber} for ${newInvoice.customerName} - Total: ${newInvoice.totalAmount}`);
    enqueueSyncOperation(
      'sale',
      {
        invoiceNumber: invNumber,
        customerId: newInvoice.customerId,
        customerName: newInvoice.customerName,
        customerPhone: newInvoice.customerPhone,
        items: newInvoice.items.map((it) => ({
          productId: it.productId,
          productName: it.productName,
          quantity: it.quantity,
          unitPricePkr: it.unitPrice,
          unit: it.unit || 'unit',
        })),
        discountPkr: newInvoice.discount || 0,
        taxPkr: newInvoice.tax || 0,
        paidAmountPkr: newInvoice.paidAmount,
        paymentMethod: newInvoice.paymentMethod,
        notes: newInvoice.notes,
      },
      newInvoice.id
    )
      .then(() => {
        if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
      })
      .catch(() => {});
    return newInvoice;
  }, [invoices.length, recordKhataTransaction, logAction, isOnline, profile.id, getProfileHint]);

  const addExpense = useCallback((expData: Omit<Expense, 'id'>) => {
    const newExp: Expense = {
      ...expData,
      id: 'exp_' + Date.now(),
    };
    setExpenses(prev => [newExp, ...prev]);
    logAction('ADD_EXPENSE', `Expense recorded: ${newExp.category} - Rs. ${newExp.amount}`);
    enqueueSyncOperation(
      'expense',
      {
        category: newExp.category,
        amountPkr: newExp.amount,
        paidVia: newExp.paidVia || 'Cash',
        notes: newExp.notes,
        date: newExp.date,
      },
      newExp.id
    )
      .then(() => {
        if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
      })
      .catch(() => {});
  }, [logAction, isOnline, profile.id, getProfileHint]);

  const deleteExpense = useCallback((id: string) => {
    setExpenses(prev => prev.filter(e => e.id !== id));
    logAction('DELETE_EXPENSE', `Deleted expense record ${id}`);
  }, [logAction]);

  const addPurchase = useCallback((purchaseData: Omit<Purchase, 'id'>) => {
    const newPurchase: Purchase = {
      ...purchaseData,
      id: 'purch_' + Date.now(),
    };

    // Add stock
    setProducts(prev => prev.map(p => {
      const match = purchaseData.items.find(item => item.productId === p.id);
      if (match) {
        return {
          ...p,
          quantity: p.quantity + match.quantity,
          purchasePrice: match.costPrice,
          updatedAt: new Date().toISOString()
        };
      }
      return p;
    }));

    // If unpaid amount, update supplier khata
    const unpaid = newPurchase.totalAmount - newPurchase.paidAmount;
    if (unpaid > 0 && newPurchase.supplierId) {
      recordKhataTransaction(
        'supplier',
        newPurchase.supplierId,
        newPurchase.supplierName,
        'purchase_credit',
        unpaid,
        `Purchase bill mal khareed`
      );
    }

    setPurchases(prev => [newPurchase, ...prev]);
    logAction('ADD_PURCHASE', `Purchased goods from ${newPurchase.supplierName} - Total: Rs. ${newPurchase.totalAmount}`);
    enqueueSyncOperation(
      'purchase',
      {
        supplierId: newPurchase.supplierId,
        supplierName: newPurchase.supplierName,
        supplierInvoiceNo: newPurchase.supplierInvoiceNo,
        items: newPurchase.items.map((it) => ({
          productId: it.productId,
          productName: it.productName,
          quantity: it.quantity,
          costPricePkr: it.costPrice,
          unit: it.unit || 'unit',
        })),
        paidAmountPkr: newPurchase.paidAmount,
        paymentMethod: 'cash',
        date: newPurchase.date,
        notes: newPurchase.notes,
      },
      newPurchase.id
    )
      .then(() => {
        if (isOnline) flushSyncQueue(profile.id || 'biz_default', getProfileHint()).catch(() => {});
      })
      .catch(() => {});
  }, [recordKhataTransaction, logAction, isOnline, profile.id, getProfileHint]);

  const resetToCleanData = useCallback((bType: BusinessTypeId = profile.businessType || 'kiryana') => {
    const bConfig = BUSINESS_TYPES[bType] || BUSINESS_TYPES.kiryana;
    const newProfile: BusinessProfile = {
      ...defaultProfile,
      businessType: bType,
      businessName: `${bConfig.name['ur-roman']} Store`,
    };
    setProfile(newProfile);
    setProducts([]);
    setInvoices([]);
    setCustomers([]);
    setSuppliers([]);
    setKhataTransactions([]);
    setExpenses([]);
    setPurchases([]);
    setAuditLogs([]);

    localStorage.setItem('asanibiz_profile', JSON.stringify(newProfile));
    localStorage.setItem('asanibiz_products', JSON.stringify([]));
    localStorage.setItem('asanibiz_invoices', JSON.stringify([]));
    localStorage.setItem('asanibiz_customers', JSON.stringify([]));
    localStorage.setItem('asanibiz_suppliers', JSON.stringify([]));
    localStorage.setItem('asanibiz_khata', JSON.stringify([]));
    localStorage.setItem('asanibiz_expenses', JSON.stringify([]));
    localStorage.setItem('asanibiz_purchases', JSON.stringify([]));
    localStorage.setItem('asanibiz_audit', JSON.stringify([]));
  }, [profile.businessType]);

  const resetToDefaults = useCallback(() => {
    resetToCleanData(profile.businessType || 'kiryana');
  }, [resetToCleanData, profile.businessType]);

  const resetToSampleData = useCallback((bType: BusinessTypeId = 'kiryana') => {
    resetToCleanData(bType);
  }, [resetToCleanData]);

  const currentLanguage: LanguageCode = profile.preferredLanguage || 'ur';
  const translate = useCallback((key: string, lang?: LanguageCode) => {
    return t(key, lang || profile.preferredLanguage || 'ur');
  }, [profile.preferredLanguage]);

  const loadInitialData = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    try {
      const businessId = profile.id || 'biz_default';
      const hint = getProfileHint();
      const [salesRes, purchasesRes, productsRes, customersRes, suppliersRes, expensesRes] = await Promise.allSettled([
        apiFetch('/api/sales?limit=50', { businessId, profileHint: hint }),
        apiFetch('/api/purchases?limit=50', { businessId, profileHint: hint }),
        apiFetch('/api/products', { businessId, profileHint: hint }),
        apiFetch('/api/customers', { businessId, profileHint: hint }),
        apiFetch('/api/suppliers', { businessId, profileHint: hint }),
        apiFetch('/api/expenses?limit=50', { businessId, profileHint: hint }),
      ]);
      if (productsRes.status === 'fulfilled' && productsRes.value.ok) {
        const prodJson = await productsRes.value.json();
        if (prodJson.success && Array.isArray(prodJson.products) && prodJson.products.length > 0) {
          setProducts((prev) => {
            const byId = new Map(prev.map((p) => [p.id, p]));
            for (const sp of prodJson.products) {
              byId.set(sp.id, {
                id: sp.id,
                name: sp.name,
                category: sp.category_name || sp.category || 'General',
                sku: sp.sku || '',
                barcode: sp.barcode || undefined,
                purchasePrice: Number(sp.purchasePrice ?? Number(sp.purchase_price_paisa || 0) / 100),
                sellingPrice: Number(sp.sellingPrice ?? Number(sp.selling_price_paisa || 0) / 100),
                quantity: Number(sp.current_stock ?? sp.quantity ?? 0),
                lowStockThreshold: Number(sp.low_stock_threshold ?? 5),
                unit: sp.unit || 'unit',
                imageUrl: sp.image_url || undefined,
                createdAt: sp.created_at || new Date().toISOString(),
                updatedAt: sp.updated_at || new Date().toISOString(),
              });
            }
            return Array.from(byId.values());
          });
        }
      }
      if (customersRes.status === 'fulfilled' && customersRes.value.ok) {
        const cJson = await customersRes.value.json();
        if (cJson.success && Array.isArray(cJson.customers) && cJson.customers.length > 0) {
          setCustomers((prev) => {
            const byId = new Map(prev.map((c) => [c.id, c]));
            for (const sc of cJson.customers) {
              byId.set(sc.id, {
                id: sc.id,
                name: sc.name,
                phone: sc.phone || '',
                address: sc.address || undefined,
                openingBalance: Number(sc.opening_balance_paisa || 0) / 100,
                currentBalance: Number(sc.currentBalance ?? Number(sc.current_balance_paisa || 0) / 100),
                creditLimit: Number(sc.creditLimit ?? Number(sc.credit_limit_paisa || 0) / 100),
                notes: sc.notes || undefined,
                createdAt: sc.created_at || new Date().toISOString(),
              });
            }
            return Array.from(byId.values());
          });
        }
      }
      if (suppliersRes.status === 'fulfilled' && suppliersRes.value.ok) {
        const sJson = await suppliersRes.value.json();
        if (sJson.success && Array.isArray(sJson.suppliers) && sJson.suppliers.length > 0) {
          setSuppliers((prev) => {
            const byId = new Map(prev.map((s) => [s.id, s]));
            for (const ss of sJson.suppliers) {
              byId.set(ss.id, {
                id: ss.id,
                name: ss.name,
                phone: ss.phone || '',
                address: ss.address || undefined,
                payableBalance: Number(ss.payableBalance ?? Number(ss.payable_balance_paisa || 0) / 100),
                notes: ss.notes || undefined,
                createdAt: ss.created_at || new Date().toISOString(),
              });
            }
            return Array.from(byId.values());
          });
        }
      }
      if (salesRes.status === 'fulfilled' && salesRes.value.ok) {
        const salesJson = await salesRes.value.json();
        if (salesJson.success && Array.isArray(salesJson.sales) && salesJson.sales.length > 0) {
          setInvoices((prev) => {
            const existingIds = new Set(prev.map((i) => i.id));
            const merged = [...prev];
            for (const s of salesJson.sales) {
              if (!existingIds.has(s.id)) {
                merged.unshift({
                  id: s.id,
                  invoiceNumber: s.invoice_number || s.invoiceNumber || 'INV',
                  customerId: s.customer_id || undefined,
                  customerName: s.customer_name || 'Walk-in Customer',
                  customerPhone: s.customer_phone || undefined,
                  items: Array.isArray(s.items) ? s.items : [],
                  subtotal: Number(s.subtotal_paisa || 0) / 100,
                  discount: Number(s.discount_paisa || 0) / 100,
                  tax: Number(s.tax_paisa || 0) / 100,
                  totalAmount: Number(s.total_amount_paisa || 0) / 100,
                  paidAmount: Number(s.paid_amount_paisa || 0) / 100,
                  balanceAmount: Math.max(0, Number(s.total_amount_paisa || 0) - Number(s.paid_amount_paisa || 0)) / 100,
                  paymentMethod: s.payment_method || 'cash',
                  paymentStatus: s.payment_status || 'paid',
                  notes: s.notes || undefined,
                  createdAt: s.created_at || new Date().toISOString(),
                });
              }
            }
            return merged;
          });
        }
      }
      if (purchasesRes.status === 'fulfilled' && purchasesRes.value.ok) {
        const purJson = await purchasesRes.value.json();
        if (purJson.success && Array.isArray(purJson.purchases) && purJson.purchases.length > 0) {
          setPurchases((prev) => {
            const existingIds = new Set(prev.map((p) => p.id));
            const merged = [...prev];
            for (const p of purJson.purchases) {
              if (!existingIds.has(p.id)) {
                merged.unshift({
                  id: p.id,
                  supplierId: p.supplier_id || undefined,
                  supplierName: p.supplier_name || 'Supplier',
                  supplierInvoiceNo: p.supplier_invoice_no || undefined,
                  items: Array.isArray(p.items) ? p.items : [],
                  totalAmount: Number(p.total_amount_paisa || 0) / 100,
                  paidAmount: Number(p.paid_amount_paisa || 0) / 100,
                  balanceAmount: Number(p.balance_amount_paisa || 0) / 100,
                  paymentStatus: p.payment_status || 'paid',
                  date: p.date || p.created_at || new Date().toISOString(),
                  notes: p.notes || undefined,
                });
              }
            }
            return merged;
          });
        }
      }
      if (expensesRes.status === 'fulfilled' && expensesRes.value.ok) {
        const expJson = await expensesRes.value.json();
        if (expJson.success && Array.isArray(expJson.expenses) && expJson.expenses.length > 0) {
          setExpenses((prev) => {
            const existingIds = new Set(prev.map((e) => e.id));
            const merged = [...prev];
            for (const ex of expJson.expenses) {
              if (!existingIds.has(ex.id)) {
                merged.unshift({
                  id: ex.id,
                  category: ex.category,
                  amount: Number(ex.amount ?? Number(ex.amount_paisa || 0) / 100),
                  date: ex.date || ex.created_at || new Date().toISOString(),
                  notes: ex.notes || undefined,
                  paidVia: ex.paid_via || 'Cash',
                });
              }
            }
            return merged;
          });
        }
      }
    } catch {
      // Offline or server unavailable; keep local state intact
    }
  }, [profile.id, getProfileHint]);

  const resolveSyncConflictItem = useCallback(async (conflictId: string, action: 'retry' | 'discard') => {
    await resolveSyncConflict(conflictId, action);
    if (action === 'retry' && isOnline) {
      await flushSyncQueue(profile.id || 'biz_default', getProfileHint());
    }
  }, [isOnline, profile.id, getProfileHint]);

  const submitShopPinUnlock = useCallback(async (pin: string) => {
    const bizId = pinPromptBusinessId || profile.id || 'biz_default';
    const res = await verifyPinAndIssueSession(bizId, pin);
    if (res.success) {
      setPinPromptBusinessId(null);
      if (isOnline) {
        void refreshAIMunshiUnreadAlertCount();
        flushSyncQueue(bizId, getProfileHint()).catch(() => {});
      }
    }
    return res;
  }, [pinPromptBusinessId, profile.id, isOnline, getProfileHint, refreshAIMunshiUnreadAlertCount]);

  const dismissShopPinPrompt = useCallback(() => {
    setPinPromptBusinessId(null);
  }, []);

  return (
    <BusinessContext.Provider
      value={{
        profile,
        updateProfile,
        currentLanguage,
        t: translate,
        products,
        addProduct,
        updateProduct,
        deleteProduct,
        adjustStock,
        invoices,
        createInvoice,
        customers,
        addCustomer,
        updateCustomer,
        suppliers,
        addSupplier,
        updateSupplier,
        khataTransactions,
        recordKhataTransaction,
        expenses,
        addExpense,
        deleteExpense,
        purchases,
        addPurchase,
        auditLogs,
        activeView,
        setActiveView,
        pendingPOSSale,
        setPendingPOSSale,
        isAIMunshiOpen,
        setIsAIMunshiOpen,
        aiMunshiUnreadAlertCount,
        refreshAIMunshiUnreadAlertCount,
        isCameraOpen,
        setIsCameraOpen,
        cameraMode,
        setCameraMode,
        onCameraCaptureCallback,
        setOnCameraCaptureCallback,
        isOnboardingOpen,
        setIsOnboardingOpen,
        isOnline,
        syncStatus,
        triggerSyncNow,
        resolveSyncConflictItem,
        pinPromptBusinessId,
        submitShopPinUnlock,
        dismissShopPinPrompt,
        resetToSampleData,
        resetToDefaults,
        resetToCleanData,
        loadInitialData,
      }}
    >
      {children}
    </BusinessContext.Provider>
  );
};

export function useBusiness() {
  const context = useContext(BusinessContext);
  if (!context) {
    throw new Error('useBusiness must be used within a BusinessProvider');
  }
  return context;
}
