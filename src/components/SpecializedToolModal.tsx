import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Check,
  AlertTriangle,
  Calculator,
  Truck,
  Clock,
  Layers,
  ScanLine,
  ShieldCheck,
  Ruler,
  Flame,
  Trash2,
  Sparkles,
  Plus,
  Loader2,
  Save,
} from 'lucide-react';
import { useBusiness } from '../context/BusinessContext';
import { t, pickLang } from '../i18n/translations';
import { apiFetch } from '../services/apiClient';

interface SpecializedToolModalProps {
  toolId: string;
  onClose: () => void;
}

interface SavedToolEntry {
  id: string;
  toolId: string;
  referenceTitle: string;
  entryData: Record<string, any>;
  createdAt?: string;
  updatedAt?: string;
  offlinePending?: boolean;
}

type TableStatus = 'vacant' | 'occupied' | 'billing';

const DEFAULT_TABLES: Record<number, TableStatus> = {
  1: 'vacant',
  2: 'vacant',
  3: 'vacant',
  4: 'vacant',
  5: 'vacant',
  6: 'vacant',
  7: 'vacant',
  8: 'vacant',
};

const STORAGE_KEY_TOOL_ENTRIES = 'asanibiz_specialized_tool_entries';

export const SpecializedToolModal: React.FC<SpecializedToolModalProps> = ({ toolId, onClose }) => {
  const { profile, products, invoices, currentLanguage, isOnline } = useBusiness();
  const businessId = profile?.id || 'biz_default';

  const [savedEntries, setSavedEntries] = useState<SavedToolEntry[]>([]);
  const [isLoadingEntries, setIsLoadingEntries] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // State for Mandi Hisaab / Weight
  const [mandiGrossWeight, setMandiGrossWeight] = useState('420');
  const [mandiKatoti, setMandiKatoti] = useState('20');
  const [mandiRate, setMandiRate] = useState('3500'); // per 40kg
  const [commissionPct, setCommissionPct] = useState('5');
  const [freightCharges, setFreightCharges] = useState('1200');
  const [labourCharges, setLabourCharges] = useState('500');
  const [mandiPartyName, setMandiPartyName] = useState('');

  // State for IMEI / Serial lookup & registration
  const [imeiQuery, setImeiQuery] = useState('');
  const [imeiDeviceName, setImeiDeviceName] = useState('');
  const [imeiWarrantyMonths, setImeiWarrantyMonths] = useState('12');

  // State for Expiry Alerts registration
  const [batchItemName, setBatchItemName] = useState('');
  const [batchNumber, setBatchNumber] = useState('');
  const [batchExpiryDate, setBatchExpiryDate] = useState('');
  const [batchQty, setBatchQty] = useState('');

  // State for Furniture Measurements
  const [custOrderName, setCustOrderName] = useState('');
  const [custLength, setCustLength] = useState('');
  const [custWood, setCustWood] = useState('');
  const [custAdvance, setCustAdvance] = useState('0');
  const [custTotal, setCustTotal] = useState('0');

  // State for Milk Collection
  const [milkSupplierName, setMilkSupplierName] = useState('');
  const [milkLitres, setMilkLitres] = useState('50');
  const [milkFat, setMilkFat] = useState('6.5');
  const [milkBaseRate, setMilkBaseRate] = useState('180');

  // State for Wastage
  const [wasteItem, setWasteItem] = useState('');
  const [wasteQty, setWasteQty] = useState('');
  const [wasteEstimatedLoss, setWasteEstimatedLoss] = useState('');

  // State for Transport Trip
  const [tripVehicle, setTripVehicle] = useState('');
  const [tripRoute, setTripRoute] = useState('');
  const [tripFreight, setTripFreight] = useState('0');
  const [tripDiesel, setTripDiesel] = useState('0');

  // State for Dine-in Tables (interactive & persisted)
  const [tableStatuses, setTableStatuses] = useState<Record<number, TableStatus>>(DEFAULT_TABLES);

  // Generic note input for default/fallback tool view
  const [customToolNote, setCustomToolNote] = useState('');

  const readLocalEntries = useCallback((): SavedToolEntry[] => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_TOOL_ENTRIES);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }, []);

  const writeLocalEntries = useCallback((all: SavedToolEntry[]) => {
    try {
      localStorage.setItem(STORAGE_KEY_TOOL_ENTRIES, JSON.stringify(all.slice(0, 200)));
    } catch {
      // ignore storage quota error
    }
  }, []);

  // Load saved entries from backend (with offline localStorage cache)
  const fetchEntries = useCallback(async () => {
    setIsLoadingEntries(true);
    const normalizedTool = toolId === 'kot' ? 'tables' : toolId;

    const loadFromLocal = () => {
      const localAll = readLocalEntries();
      const filtered = localAll.filter((e) => e.toolId === normalizedTool);
      setSavedEntries(filtered);
      if (normalizedTool === 'tables') {
        const tableEntry = filtered.find((e) => e.id === `tables_${businessId}`);
        if (tableEntry?.entryData?.statuses) {
          setTableStatuses({ ...DEFAULT_TABLES, ...tableEntry.entryData.statuses });
        }
      }
    };

    if (!isOnline) {
      loadFromLocal();
      setIsLoadingEntries(false);
      return;
    }

    try {
      const res = await apiFetch(`/api/specialized-tools/entries?toolId=${encodeURIComponent(normalizedTool)}`, {
        businessId,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data.success && Array.isArray(data.entries)) {
        setSavedEntries(data.entries);
        // Merge into local cache
        const others = readLocalEntries().filter((e) => e.toolId !== normalizedTool);
        writeLocalEntries([...data.entries, ...others]);

        if (normalizedTool === 'tables') {
          const tableEntry = data.entries.find((e: SavedToolEntry) => e.id === `tables_${businessId}`);
          if (tableEntry?.entryData?.statuses) {
            setTableStatuses({ ...DEFAULT_TABLES, ...tableEntry.entryData.statuses });
          }
        }
      } else {
        loadFromLocal();
      }
    } catch {
      loadFromLocal();
    } finally {
      setIsLoadingEntries(false);
    }
  }, [toolId, businessId, isOnline, readLocalEntries, writeLocalEntries]);

  useEffect(() => {
    fetchEntries();
  }, [fetchEntries]);

  const showNotice = (type: 'success' | 'error' | 'info', text: string) => {
    setStatusNotice({ type, text });
    setTimeout(() => {
      setStatusNotice((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  };

  const persistEntry = async (
    targetToolId: string,
    referenceTitle: string,
    entryData: Record<string, any>,
    explicitId?: string
  ): Promise<boolean> => {
    setIsSaving(true);
    const entryId = explicitId || `tool_${targetToolId}_${Date.now()}`;
    const newEntry: SavedToolEntry = {
      id: entryId,
      toolId: targetToolId,
      referenceTitle,
      entryData,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      if (isOnline) {
        const res = await apiFetch('/api/specialized-tools/entries', {
          method: 'POST',
          businessId,
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            id: explicitId,
            toolId: targetToolId,
            referenceTitle,
            entryData,
          }),
        });
        const data = await res.json();
        if (res.ok && data.success && data.entry) {
          setSavedEntries((prev) => [data.entry, ...prev.filter((e) => e.id !== data.entry.id)]);
          const others = readLocalEntries().filter((e) => e.id !== data.entry.id);
          writeLocalEntries([data.entry, ...others]);
          showNotice(
            'success',
            pickLang(currentLanguage, {
              ur: 'ریکارڈ کامیابی سے محفوظ ہو گیا۔',
              sd: 'رڪارڊ ڪاميابي سان محفوظ ٿي ويو.',
              pa: 'ریکارڈ کامیابی نال محفوظ ہو گیا اے.',
              ps: 'ریکارډ په بریالیتوب سره خوندي شو.',
              en: 'Record saved successfully.',
            })
          );
          return true;
        }
        throw new Error(data.error || 'Save failed');
      }
      throw new Error('offline');
    } catch {
      // Honest offline local fallback
      const offlineEntry = { ...newEntry, offlinePending: true };
      setSavedEntries((prev) => [offlineEntry, ...prev.filter((e) => e.id !== offlineEntry.id)]);
      const others = readLocalEntries().filter((e) => e.id !== offlineEntry.id);
      writeLocalEntries([offlineEntry, ...others]);
      showNotice(
        'info',
        pickLang(currentLanguage, {
          ur: 'آف لائن مقامی ریکارڈ میں محفوظ کر لیا گیا۔',
          sd: 'آف لائن مقامي رڪارڊ ۾ محفوظ ڪيو ويو.',
          pa: 'آف لائن مقامی ریکارڈ وچ محفوظ کر لیا گیا اے.',
          ps: 'په آفلاین محلي حافظه کې خوندي شو.',
          en: 'Saved locally (offline mode).',
        })
      );
      return true;
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteEntry = async (entryId: string) => {
    try {
      if (isOnline) {
        await apiFetch(`/api/specialized-tools/entries/${encodeURIComponent(entryId)}`, {
          method: 'DELETE',
          businessId,
        });
      }
    } catch {
      // still remove from local list if offline
    }
    setSavedEntries((prev) => prev.filter((e) => e.id !== entryId));
    writeLocalEntries(readLocalEntries().filter((e) => e.id !== entryId));
  };

  // Calculations
  const netWeightKg = Math.max(0, (parseFloat(mandiGrossWeight) || 0) - (parseFloat(mandiKatoti) || 0));
  const mandiGrossAmount = (netWeightKg / 40) * (parseFloat(mandiRate) || 0);
  const mandiCommissionAmt = (mandiGrossAmount * (parseFloat(commissionPct) || 0)) / 100;
  const mandiNetAmount = Math.max(
    0,
    mandiGrossAmount - mandiCommissionAmt - (parseFloat(freightCharges) || 0) - (parseFloat(labourCharges) || 0)
  );

  const calculatedMilkRate = (parseFloat(milkBaseRate) || 0) * ((parseFloat(milkFat) || 0) / 6.0);
  const totalMilkPayout = (parseFloat(milkLitres) || 0) * calculatedMilkRate;

  const tripEstimatedProfit = (parseFloat(tripFreight) || 0) - (parseFloat(tripDiesel) || 0);

  // Real product / invoice lookup for IMEI / Serial tool
  const trimmedImei = imeiQuery.trim().toLowerCase();
  const matchedProductImei = trimmedImei
    ? products.find(
        (p) =>
          (p.barcode && p.barcode.toLowerCase().includes(trimmedImei)) ||
          (p.sku && p.sku.toLowerCase().includes(trimmedImei)) ||
          p.name.toLowerCase().includes(trimmedImei)
      )
    : undefined;
  const matchedInvoiceImei = trimmedImei
    ? invoices.find(
        (inv) =>
          inv.invoiceNumber.toLowerCase().includes(trimmedImei) ||
          (inv.notes && inv.notes.toLowerCase().includes(trimmedImei))
      )
    : undefined;
  const matchedSavedImei = trimmedImei
    ? savedEntries.find(
        (e) =>
          e.referenceTitle.toLowerCase().includes(trimmedImei) ||
          String(e.entryData?.imei || '').toLowerCase().includes(trimmedImei)
      )
    : undefined;

  // Real near-expiry or low-stock products for expiry_alerts
  const productExpiryItems = products.filter((p) => {
    const exp = p.customData?.expiryDate;
    if (!exp) return false;
    const daysLeft = Math.ceil((new Date(exp).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
    return daysLeft <= 90;
  });

  const cycleTableStatus = async (tabNo: number) => {
    const cur = tableStatuses[tabNo] || 'vacant';
    const next: TableStatus = cur === 'vacant' ? 'occupied' : cur === 'occupied' ? 'billing' : 'vacant';
    const updated = { ...tableStatuses, [tabNo]: next };
    setTableStatuses(updated);
    await persistEntry(
      'tables',
      'Restaurant Table Statuses',
      { statuses: updated },
      `tables_${businessId}`
    );
  };

  const handleLogWastage = async () => {
    const cleanName = wasteItem.trim();
    const numericQty = parseFloat(wasteQty);
    if (!cleanName || isNaN(numericQty) || numericQty <= 0) {
      showNotice(
        'error',
        pickLang(currentLanguage, {
          ur: 'برائے مہربانی آئٹم کا نام اور درست مثبت مقدار درج کریں۔',
          sd: 'مهرباني ڪري شيءِ جو نالو ۽ صحيح مقدار درج ڪريو.',
          pa: 'مہربانی کر کے آئٹم دا ناں تے درست مقدار درج کرو.',
          ps: 'مهرباني وکړئ د توکي نوم او سمه اندازه ولیکئ.',
          en: 'Please enter an item name and valid positive quantity.',
        })
      );
      return;
    }

    setIsSaving(true);
    try {
      if (isOnline) {
        const res = await apiFetch('/api/specialized-tools/wastage', {
          method: 'POST',
          businessId,
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            toolId: 'wastage',
            productName: cleanName,
            quantity: numericQty,
            unit: 'unit',
            estimatedLoss: parseFloat(wasteEstimatedLoss) || 0,
            reason: 'manual_wastage_log',
          }),
        });
        const data = await res.json();
        if (res.ok && data.success && data.entry) {
          setSavedEntries((prev) => [data.entry, ...prev]);
          setWasteItem('');
          setWasteQty('');
          setWasteEstimatedLoss('');
          showNotice(
            'success',
            pickLang(currentLanguage, {
              ur: 'ضائع شدہ مال کا ریکارڈ محفوظ ہو گیا۔',
              sd: 'ضائع ٿيل مال جو رڪارڊ محفوظ ٿي ويو.',
              pa: 'ضائع شدہ مال دا ریکارڈ محفوظ ہو گیا اے.',
              ps: 'د ضایع شوي مال ریکارډ خوندي شو.',
              en: 'Wastage record saved successfully.',
            })
          );
          setIsSaving(false);
          return;
        }
      }
      throw new Error('offline');
    } catch {
      await persistEntry('wastage', cleanName, {
        productName: cleanName,
        quantity: numericQty,
        estimatedLossPkr: parseFloat(wasteEstimatedLoss) || 0,
      });
      setWasteItem('');
      setWasteQty('');
      setWasteEstimatedLoss('');
    } finally {
      setIsSaving(false);
    }
  };

  const renderSavedEntriesList = (titleLabel: string) => {
    const visibleEntries = savedEntries.filter((e) => e.toolId !== 'tables');
    if (isLoadingEntries) {
      return (
        <div className="pt-3 border-t border-slate-200 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          <span>{t('loading', currentLanguage)}</span>
        </div>
      );
    }
    if (visibleEntries.length === 0) return null;

    return (
      <div className="pt-3 border-t border-slate-200 space-y-2">
        <div className="text-xs font-bold text-slate-700 font-arabic">{titleLabel} ({visibleEntries.length})</div>
        <div className="space-y-1.5 max-h-40 overflow-y-auto">
          {visibleEntries.slice(0, 8).map((entry) => (
            <div
              key={entry.id}
              className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-2 text-xs"
            >
              <div className="min-w-0">
                <div className="font-bold text-slate-800 truncate">{entry.referenceTitle}</div>
                <div className="text-[11px] text-slate-500 truncate">
                  {Object.entries(entry.entryData || {})
                    .filter(([, v]) => v !== undefined && v !== '' && typeof v !== 'object')
                    .slice(0, 3)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(' • ')}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleDeleteEntry(entry.id)}
                className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg cursor-pointer shrink-0"
                title={t('delete', currentLanguage)}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderContent = () => {
    switch (toolId) {
      case 'mandi_hisaab':
      case 'weight':
      case 'commission':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-amber-50 rounded-xl border border-amber-200">
              <h3 className="font-bold text-amber-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Calculator className="w-5 h-5 text-amber-700" />
                {pickLang(currentLanguage, {
                  ur: 'روزانہ منڈی کاٹ کٹوتی و بیجک حساب',
                  sd: 'روزانو منڊي ڪاٽ ڪٽوتي ۽ بيجڪ حساب',
                  pa: 'روزانہ منڈی کاٹ کٹوتی تے بیجک حساب',
                  ps: 'د منډۍ ورځنی کمیشن او بیجک حساب',
                  en: 'Daily Mandi Katoti & Auction Calculator',
                })}
              </h3>
              <p className="text-xs text-amber-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'کل وزن، باردانہ کٹوتی، 40 کلو من ریٹ اور آڑھت کمیشن کا فوری حساب',
                  sd: 'ڪل وزن، بارداني ڪٽوتي، 40 ڪلو مڻ ريٽ ۽ آڙھت ڪميشن جو فوري حساب',
                  pa: 'کل وزن، باردانہ کٹوتی، 40 کلو من ریٹ تے آڑھت کمیشن دا فوری حساب',
                  ps: 'د ټول وزن، باردانه، ۴۰ کیلو من نرخ او کمیشن سمدستي حساب',
                  en: 'Instant calculation for gross weight, deduction, rate per 40kg, and commission.',
                })}
              </p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                {pickLang(currentLanguage, {
                  ur: 'بیوپاری / پارٹی نام (اختیاری)',
                  sd: 'واپاري / پارٽي جو نالو (اختياري)',
                  pa: 'بیوپاری / پارٹی دا ناں (اختیاری)',
                  ps: 'د سوداګر / ګوند نوم (اختیاري)',
                  en: 'Party / Grower Name (Optional)',
                })}
              </label>
              <input
                type="text"
                value={mandiPartyName}
                onChange={(e) => setMandiPartyName(e.target.value)}
                placeholder="e.g. Haji Akram Lot #4"
                className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-xs font-semibold"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'کل وزن (کلوگرام)',
                    sd: 'ڪل وزن (ڪلوگرام)',
                    pa: 'کل وزن (کلوگرام)',
                    ps: 'ټول وزن (کیلوګرام)',
                    en: 'Gross Weight (Kg)',
                  })}
                </label>
                <input
                  type="number"
                  value={mandiGrossWeight}
                  onChange={(e) => setMandiGrossWeight(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'کاٹ کٹوتی / باردانہ (کلو)',
                    sd: 'ڪاٽ ڪٽوتي / باردانو (ڪلو)',
                    pa: 'کاٹ کٹوتی / باردانہ (کلو)',
                    ps: 'کاټ کټوتي / باردانه (کیلو)',
                    en: 'Katoti / Deduction (Kg)',
                  })}
                </label>
                <input
                  type="number"
                  value={mandiKatoti}
                  onChange={(e) => setMandiKatoti(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'ریٹ فی 40 کلو (من)',
                    sd: 'ريٽ في 40 ڪلو (مڻ)',
                    pa: 'ریٹ فی 40 کلو (من)',
                    ps: 'نرخ په ۴۰ کیلو (من)',
                    en: 'Rate per 40kg (Maund)',
                  })}
                </label>
                <input
                  type="number"
                  value={mandiRate}
                  onChange={(e) => setMandiRate(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'آڑھت کمیشن شرح (%)',
                    sd: 'آڙھت ڪميشن (%)',
                    pa: 'آڑھت کمیشن (%)',
                    ps: 'د کمیشن کچه (%)',
                    en: 'Commission Rate (%)',
                  })}
                </label>
                <input
                  type="number"
                  value={commissionPct}
                  onChange={(e) => setCommissionPct(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'گاڑی کرایہ (روپے)',
                    sd: 'گاڏي ڪرايو (رپيا)',
                    pa: 'گڈی کرایہ (روپے)',
                    ps: 'د موټر کرایه (روپۍ)',
                    en: 'Freight (PKR)',
                  })}
                </label>
                <input
                  type="number"
                  value={freightCharges}
                  onChange={(e) => setFreightCharges(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'پلے داری / مزدوری (روپے)',
                    sd: 'مزدوري / پلئي داري (رپيا)',
                    pa: 'پلے داری / مزدوری (روپے)',
                    ps: 'مزدوري (روپۍ)',
                    en: 'Labour / Palle-dari',
                  })}
                </label>
                <input
                  type="number"
                  value={labourCharges}
                  onChange={(e) => setLabourCharges(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm"
                />
              </div>
            </div>

            <div className="p-4 bg-slate-900 text-white rounded-xl space-y-2">
              <div className="flex justify-between text-xs text-slate-300">
                <span>
                  {pickLang(currentLanguage, {
                    ur: 'صافی وزن (Net Weight):',
                    sd: 'صاف وزن:',
                    pa: 'صافی وزن:',
                    ps: 'خالص وزن:',
                    en: 'Net Weight:',
                  })}
                </span>
                <span className="font-bold text-amber-300">
                  {netWeightKg.toFixed(1)} Kg ({(netWeightKg / 40).toFixed(2)} Maunds)
                </span>
              </div>
              <div className="flex justify-between text-xs text-slate-300">
                <span>
                  {pickLang(currentLanguage, {
                    ur: 'کل مال مالیت (Gross):',
                    sd: 'ڪل رقم:',
                    pa: 'کل مالیت:',
                    ps: 'ټول مبلغ:',
                    en: 'Gross Total:',
                  })}
                </span>
                <span className="font-bold">Rs. {Math.round(mandiGrossAmount).toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-xs text-rose-300">
                <span>
                  {pickLang(currentLanguage, {
                    ur: `منفی کمیشن (${commissionPct}%):`,
                    sd: `ڪميشن ڪٽوتي (${commissionPct}%):`,
                    pa: `منفی کمیشن (${commissionPct}%):`,
                    ps: `کمیشن (${commissionPct}%):`,
                    en: `Less Commission (${commissionPct}%):`,
                  })}
                </span>
                <span>- Rs. {Math.round(mandiCommissionAmt).toLocaleString()}</span>
              </div>
              <div className="pt-2 border-t border-slate-700 flex justify-between items-center text-sm font-extrabold text-emerald-400">
                <span>
                  {pickLang(currentLanguage, {
                    ur: 'خالص ادائیگی (Net Payout):',
                    sd: 'خالص ادائگي:',
                    pa: 'خالص ادائیگی:',
                    ps: 'خالص تادیه:',
                    en: 'Net Payout:',
                  })}
                </span>
                <span className="text-base sm:text-lg">Rs. {Math.round(mandiNetAmount).toLocaleString()}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={isSaving}
              onClick={() =>
                persistEntry(toolId, mandiPartyName.trim() || `Mandi Lot ${netWeightKg.toFixed(0)} Kg`, {
                  netWeightKg: Number(netWeightKg.toFixed(2)),
                  ratePer40Kg: Number(mandiRate) || 0,
                  commissionAmt: Math.round(mandiCommissionAmt),
                  netPayout: Math.round(mandiNetAmount),
                })
              }
              className="w-full py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>
                {pickLang(currentLanguage, {
                  ur: 'منڈی بیجک محفوظ کریں',
                  sd: 'منڊي حساب محفوظ ڪريو',
                  pa: 'منڈی حساب محفوظ کرو',
                  ps: 'د منډۍ حساب خوندي کړئ',
                  en: 'Save Mandi Calculation',
                })}
              </span>
            </button>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ منڈی بیجک',
                sd: 'محفوظ ٿيل منڊي حساب',
                pa: 'محفوظ منڈی بیجک',
                ps: 'خوندي شوي حسابونه',
                en: 'Saved Mandi Records',
              })
            )}
          </div>
        );

      case 'imei':
      case 'serial':
      case 'warranty':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-blue-50 rounded-xl border border-blue-200">
              <h3 className="font-bold text-blue-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <ScanLine className="w-5 h-5 text-blue-700" />
                {pickLang(currentLanguage, {
                  ur: 'IMEI / سیریل نمبر تلاش و وارنٹی ریکارڈ',
                  sd: 'IMEI / سيريل نمبر ڳولا ۽ وارنٽي رڪارڊ',
                  pa: 'IMEI / سیریل نمبر لبھن تے وارنٹی ریکارڈ',
                  ps: 'د IMEI / سریال نمبر لټون او تضمین ثبت',
                  en: 'IMEI / Serial Lookup & Warranty Registry',
                })}
              </h3>
              <p className="text-xs text-blue-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'اسٹاک، بلز اور رجسٹرڈ وارنٹی ریکارڈ میں IMEI یا سیریل تلاش یا درج کریں۔',
                  sd: 'اسٽاڪ، بلن ۽ وارنٽي رڪارڊ ۾ IMEI يا سيريل نمبر ڳوليو يا محفوظ ڪريو.',
                  pa: 'سٹاک، بلز تے وارنٹی ریکارڈ وچ IMEI یا سیریل نمبر لبھو یا محفوظ کرو.',
                  ps: 'په زېرمه، بلونو او تضمین ریکارډ کې IMEI یا سریال وپلټئ یا ثبت کړئ.',
                  en: 'Search live inventory, invoices, and saved warranty records or register a new IMEI.',
                })}
              </p>
            </div>

            <div>
              <input
                type="text"
                placeholder={pickLang(currentLanguage, {
                  ur: '15 ہندسوں کا IMEI یا سیریل درج کریں...',
                  sd: '15 انگن وارو IMEI يا سيريل لکو...',
                  pa: '15 ہندسیاں دا IMEI یا سیریل لکھو...',
                  ps: 'د ۱۵ عددو IMEI یا سریال ولیکئ...',
                  en: 'Enter IMEI, barcode, or serial number...',
                })}
                value={imeiQuery}
                onChange={(e) => setImeiQuery(e.target.value)}
                className="w-full px-3 py-2 bg-slate-100 rounded-lg border border-slate-300 text-sm font-mono"
              />
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs">
              {!trimmedImei ? (
                <div className="text-center py-4 text-slate-500">
                  <ShieldCheck className="w-7 h-7 text-blue-400 mx-auto mb-1.5 opacity-60" />
                  {pickLang(currentLanguage, {
                    ur: 'تلاش کے لیے اوپر IMEI یا سیریل نمبر لکھیں۔',
                    sd: 'ڳولا لاءِ مٿي IMEI يا سيريل نمبر لکو.',
                    pa: 'لبھن لئی اتے IMEI یا سیریل نمبر لکھو.',
                    ps: 'د لټون لپاره پورته IMEI یا سریال ولیکئ.',
                    en: 'Type an IMEI or serial number above to search live records.',
                  })}
                </div>
              ) : matchedSavedImei || matchedProductImei || matchedInvoiceImei ? (
                <div className="space-y-2 text-slate-800">
                  {matchedSavedImei && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg">
                      <div className="font-bold text-emerald-900">✓ {matchedSavedImei.referenceTitle}</div>
                      <div className="text-[11px] text-emerald-800 font-mono">
                        IMEI: {matchedSavedImei.entryData?.imei} • Warranty: {matchedSavedImei.entryData?.warrantyMonths || 12} mo
                      </div>
                    </div>
                  )}
                  {matchedProductImei && (
                    <div className="p-2.5 bg-blue-50 border border-blue-200 rounded-lg">
                      <div className="font-bold text-blue-900">{matchedProductImei.name}</div>
                      <div className="text-[11px] text-blue-800">
                        SKU: {matchedProductImei.sku} • Stock: {matchedProductImei.quantity} • Rs. {matchedProductImei.sellingPrice}
                      </div>
                    </div>
                  )}
                  {matchedInvoiceImei && (
                    <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg">
                      <div className="font-bold text-amber-900">Invoice: {matchedInvoiceImei.invoiceNumber}</div>
                      <div className="text-[11px] text-amber-800">
                        {matchedInvoiceImei.customerName} • Rs. {matchedInvoiceImei.totalAmount}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-amber-800 font-semibold">
                    {pickLang(currentLanguage, {
                      ur: `"${imeiQuery}" کسی موجودہ ریکارڈ میں نہیں ملا۔ آپ اسے وارنٹی رجسٹر میں محفوظ کر سکتے ہیں:`,
                      sd: `"${imeiQuery}" ڪنهن به موجوده رڪارڊ ۾ نه مليو. هيٺ وارنٽي رڪارڊ ۾ شامل ڪريو:`,
                      pa: `"${imeiQuery}" کسے ریکارڈ وچ نہیں ملیا۔ تھلے وارنٹی رجسٹر وچ محفوظ کرو:`,
                      ps: `"${imeiQuery}" په اوسنیو ریکارډونو کې ونه موندل شو. لاندې یې ثبت کړئ:`,
                      en: `No existing match for "${imeiQuery}". Register it to warranty records below:`,
                    })}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={imeiDeviceName}
                      onChange={(e) => setImeiDeviceName(e.target.value)}
                      placeholder="Model / Device Name"
                      className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                    />
                    <input
                      type="number"
                      value={imeiWarrantyMonths}
                      onChange={(e) => setImeiWarrantyMonths(e.target.value)}
                      placeholder="Warranty (Months)"
                      className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={async () => {
                      if (!imeiDeviceName.trim()) return;
                      await persistEntry('imei', `${imeiDeviceName.trim()} (${imeiQuery.trim()})`, {
                        imei: imeiQuery.trim(),
                        device: imeiDeviceName.trim(),
                        warrantyMonths: Number(imeiWarrantyMonths) || 12,
                      });
                      setImeiDeviceName('');
                    }}
                    className="w-full py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold text-xs flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>
                      {pickLang(currentLanguage, {
                        ur: 'IMEI وارنٹی محفوظ کریں',
                        sd: 'IMEI وارنٽي محفوظ ڪريو',
                        pa: 'IMEI وارنٹی محفوظ کرو',
                        ps: 'IMEI تضمین خوندي کړئ',
                        en: 'Register IMEI & Warranty',
                      })}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'رجسٹرڈ IMEI و وارنٹی ریکارڈ',
                sd: 'رجسٽرڊ IMEI ۽ وارنٽي',
                pa: 'رجسٹرڈ IMEI تے وارنٹی',
                ps: 'ثبت شوي IMEI او تضمین',
                en: 'Registered IMEI & Warranty Records',
              })
            )}
          </div>
        );

      case 'batch':
      case 'expiry':
      case 'expiry_alerts':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-cyan-50 rounded-xl border border-cyan-200">
              <h3 className="font-bold text-cyan-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Clock className="w-5 h-5 text-cyan-700" />
                {pickLang(currentLanguage, {
                  ur: 'میڈیسن ایکسپائری و بیچ نمبر مانیٹرنگ',
                  sd: 'دوائن جي ايڪسپائري ۽ بيچ مانيٽرنگ',
                  pa: 'میڈیسن ایکسپائری تے بیچ مانیٹرنگ',
                  ps: 'د درملو د ختمېدو نېټه او بیچ څارنه',
                  en: 'Batch & Near-Expiry Alerts',
                })}
              </h3>
              <p className="text-xs text-cyan-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'وہ اشیاء جن کی ایکسپائری تاریخ قریب ہے یا نیا بیچ الرٹ درج کریں۔',
                  sd: 'اهي شيون جن جي ايڪسپائري ويجهو آهي يا نئون بيچ الرٽ داخل ڪريو.',
                  pa: 'اوہ چیزاں جنہاں دی ایکسپائری نیڑے اے یا نواں بیچ الرٹ درج کرو.',
                  ps: 'هغه توکي چې د ختمېدو نېټه یې نږدې ده یا نوی بیچ ثبت کړئ.',
                  en: 'Monitor products expiring within 90 days or log new batch expiry alerts.',
                })}
              </p>
            </div>

            {productExpiryItems.length > 0 && (
              <div className="space-y-2">
                {productExpiryItems.map((p) => (
                  <div key={p.id} className="p-3 bg-amber-50 rounded-xl border border-amber-200 flex justify-between items-center text-xs">
                    <div>
                      <h4 className="font-bold text-slate-900">{p.name}</h4>
                      <p className="text-[11px] text-slate-600 font-mono">
                        SKU: {p.sku} • Qty: {p.quantity} {p.unit}
                      </p>
                    </div>
                    <span className="px-2.5 py-1 text-[11px] font-bold rounded-full bg-amber-200 text-amber-900">
                      Exp: {p.customData?.expiryDate}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2.5">
              <div className="text-xs font-bold text-slate-800">
                {pickLang(currentLanguage, {
                  ur: 'نیا بیچ و ایکسپائری الرٹ شامل کریں',
                  sd: 'نئون بيچ ۽ ايڪسپائري الرٽ شامل ڪريو',
                  pa: 'نواں بیچ تے ایکسپائری الرٹ شامل کرو',
                  ps: 'د نوي بیچ او پای نېټه اضافه کړئ',
                  en: 'Add Batch Expiry Alert',
                })}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={batchItemName}
                  onChange={(e) => setBatchItemName(e.target.value)}
                  placeholder="Medicine / Product Name"
                  className="col-span-2 px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="text"
                  value={batchNumber}
                  onChange={(e) => setBatchNumber(e.target.value)}
                  placeholder="Batch No (e.g. B-102)"
                  className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="date"
                  value={batchExpiryDate}
                  onChange={(e) => setBatchExpiryDate(e.target.value)}
                  className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="text"
                  value={batchQty}
                  onChange={(e) => setBatchQty(e.target.value)}
                  placeholder="Qty (e.g. 20 boxes)"
                  className="col-span-2 px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <button
                type="button"
                disabled={isSaving || !batchItemName.trim()}
                onClick={async () => {
                  await persistEntry('batch', batchItemName.trim(), {
                    batch: batchNumber.trim() || 'N/A',
                    expiryDate: batchExpiryDate || 'N/A',
                    qty: batchQty.trim() || '1',
                  });
                  setBatchItemName('');
                  setBatchNumber('');
                  setBatchExpiryDate('');
                  setBatchQty('');
                }}
                className="w-full py-2 bg-cyan-700 hover:bg-cyan-800 disabled:opacity-50 text-white rounded-lg font-bold text-xs cursor-pointer"
              >
                {t('save', currentLanguage)}
              </button>
            </div>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ بیچ و ایکسپائری فہرست',
                sd: 'محفوظ ٿيل بيچ ۽ ايڪسپائري لسٽ',
                pa: 'محفوظ بیچ تے ایکسپائری لسٹ',
                ps: 'خوندي شوي بیچ لیست',
                en: 'Saved Batch & Expiry Entries',
              })
            )}
          </div>
        );

      case 'measurements':
      case 'advance':
      case 'production':
      case 'delivery':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-amber-50 rounded-xl border border-amber-200">
              <h3 className="font-bold text-amber-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Ruler className="w-5 h-5 text-amber-700" />
                {pickLang(currentLanguage, {
                  ur: 'کسٹم فرنیچر آرڈر و ورکشاپ پیمائش',
                  sd: 'ڪسٽم فرنيچر آرڊر ۽ ورڪشاپ ماپ',
                  pa: 'کسٹم فرنیچر آرڈر تے ورکشاپ پیمائش',
                  ps: 'د فرمایشي فرنیچر اندازه او بیانه',
                  en: 'Custom Order & Carpentry Measurements',
                })}
              </h3>
              <p className="text-xs text-amber-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'آرڈر کی تفصیل، لکڑی کی قسم، بیعانہ اور بقایا رقم محفوظ کریں۔',
                  sd: 'آرڊر جو تفصيل، ڪاٺ جو قسم، بيعانو ۽ بقايا رقم محفوظ ڪريو.',
                  pa: 'آرڈر دی تفصیل، لکڑی دی قسم، بیعانہ تے بقایا رقم محفوظ کرو.',
                  ps: 'د آرډر تفصیل، د لرګي ډول، بیانه او پاتې حساب خوندي کړئ.',
                  en: 'Record custom order details, material, advance payment, and balance due.',
                })}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'آرڈر آئٹم / تفصیل',
                    sd: 'آرڊر شيءِ / تفصيل',
                    pa: 'آرڈر آئٹم / تفصیل',
                    ps: 'د آرډر توکی / تفصیل',
                    en: 'Item Description',
                  })}
                </label>
                <input
                  type="text"
                  value={custOrderName}
                  onChange={(e) => setCustOrderName(e.target.value)}
                  placeholder="e.g. Sofa Set (3+2+1)"
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'پیمائش (سائز)',
                    sd: 'ماپ (سائيز)',
                    pa: 'پیمائش (سائز)',
                    ps: 'اندازه (سایز)',
                    en: 'Measurements (Size)',
                  })}
                </label>
                <input
                  type="text"
                  value={custLength}
                  onChange={(e) => setCustLength(e.target.value)}
                  placeholder="e.g. 7 ft × 3 ft"
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'لکڑی / میٹریل',
                    sd: 'ڪاٺ / مواد',
                    pa: 'لکڑی / میٹریل',
                    ps: 'لرګی / مواد',
                    en: 'Wood / Material',
                  })}
                </label>
                <input
                  type="text"
                  value={custWood}
                  onChange={(e) => setCustWood(e.target.value)}
                  placeholder="e.g. Sheesham"
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'کل طے شدہ رقم (PKR)',
                    sd: 'ڪل طئي ٿيل رقم (PKR)',
                    pa: 'کل طے شدہ رقم (PKR)',
                    ps: 'ټول مبلغ (PKR)',
                    en: 'Total Agreed (PKR)',
                  })}
                </label>
                <input
                  type="number"
                  value={custTotal}
                  onChange={(e) => setCustTotal(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'وصول شدہ بیعانہ (Advance)',
                    sd: 'وصول ٿيل بيعانو',
                    pa: 'ملیا بیعانہ (Advance)',
                    ps: 'اخیستل شوې بیانه',
                    en: 'Advance Received',
                  })}
                </label>
                <input
                  type="number"
                  value={custAdvance}
                  onChange={(e) => setCustAdvance(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold text-emerald-600"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-900 text-white rounded-xl flex justify-between items-center text-xs">
              <span>
                {pickLang(currentLanguage, {
                  ur: 'بقایا رقم ڈلیوری پر:',
                  sd: 'ڊليوري تي بقايا رقم:',
                  pa: 'ڈلیوری تے بقایا رقم:',
                  ps: 'د سپارلو پر مهال پاتې پیسې:',
                  en: 'Remaining at Delivery:',
                })}
              </span>
              <span className="text-base font-bold text-amber-300">
                Rs. {Math.max(0, (parseFloat(custTotal) || 0) - (parseFloat(custAdvance) || 0)).toLocaleString()}
              </span>
            </div>

            <button
              type="button"
              disabled={isSaving || !custOrderName.trim()}
              onClick={async () => {
                const remaining = Math.max(0, (parseFloat(custTotal) || 0) - (parseFloat(custAdvance) || 0));
                await persistEntry(toolId, custOrderName.trim(), {
                  size: custLength.trim(),
                  material: custWood.trim(),
                  totalPkr: parseFloat(custTotal) || 0,
                  advancePkr: parseFloat(custAdvance) || 0,
                  remainingPkr: remaining,
                });
                setCustOrderName('');
                setCustLength('');
                setCustWood('');
              }}
              className="w-full py-2.5 bg-amber-700 hover:bg-amber-800 disabled:opacity-50 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>{t('save', currentLanguage)}</span>
            </button>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ کسٹم آرڈرز',
                sd: 'محفوظ ٿيل ڪسٽم آرڊر',
                pa: 'محفوظ کسٹم آرڈرز',
                ps: 'خوندي شوي فرمایشي آرډرونه',
                en: 'Saved Custom Orders',
              })
            )}
          </div>
        );

      case 'milk_collection':
      case 'fat':
      case 'daily_hisaab':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-sky-50 rounded-xl border border-sky-200">
              <h3 className="font-bold text-sky-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Layers className="w-5 h-5 text-sky-700" />
                {pickLang(currentLanguage, {
                  ur: 'روزانہ دودھ وصولی و فیٹ (Fat %) حساب',
                  sd: 'روزانو کير وصولي ۽ فيٽ (Fat %) حساب',
                  pa: 'روزانہ دودھ وصولی تے فیٹ (Fat %) حساب',
                  ps: 'د شیدو ورځنی حساب او غوړ (%)',
                  en: 'Daily Milk Collection & Fat % Payout',
                })}
              </h3>
              <p className="text-xs text-sky-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'دودھ کی مقدار، چکنائی فیٹ اور مقررہ ریٹ پر ادائیگی کا حساب و اندراج',
                  sd: 'کير جي مقدار، فيٽ ۽ مقرر ريٽ موجب ادائگي جو حساب',
                  pa: 'دودھ دی مقدار، فیٹ تے مقرر ریٹ مطابق ادائیگی دا حساب',
                  ps: 'د شیدو اندازه، غوړ او ټاکلي نرخ له مخې حساب',
                  en: 'Calculate payout based on volume and fat percentage, and save to ledger.',
                })}
              </p>
            </div>

            <div>
              <input
                type="text"
                value={milkSupplierName}
                onChange={(e) => setMilkSupplierName(e.target.value)}
                placeholder={pickLang(currentLanguage, {
                  ur: 'گوالا / سپلائر کا نام (اختیاری)',
                  sd: 'گوالو / سپلائر جو نالو (اختياري)',
                  pa: 'گوالا / سپلائر دا ناں (اختیاری)',
                  ps: 'د سپلائر نوم (اختیاري)',
                  en: 'Supplier / Dairy Farmer Name (Optional)',
                })}
                className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-semibold"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'مقدار (لیٹر)',
                    sd: 'مقدار (ليٽر)',
                    pa: 'مقدار (لیٹر)',
                    ps: 'اندازه (لیټره)',
                    en: 'Volume (Litres)',
                  })}
                </label>
                <input
                  type="number"
                  value={milkLitres}
                  onChange={(e) => setMilkLitres(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'چکنائی (Fat %)',
                    sd: 'فيٽ (Fat %)',
                    pa: 'چکنائی (Fat %)',
                    ps: 'غوړ (Fat %)',
                    en: 'Fat %',
                  })}
                </label>
                <input
                  type="number"
                  step="0.1"
                  value={milkFat}
                  onChange={(e) => setMilkFat(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'بیس ریٹ (6.0 فیٹ)',
                    sd: 'بيس ريٽ (6.0 فيٽ)',
                    pa: 'بیس ریٹ (6.0 فیٹ)',
                    ps: 'اساسي نرخ',
                    en: 'Base Rate',
                  })}
                </label>
                <input
                  type="number"
                  value={milkBaseRate}
                  onChange={(e) => setMilkBaseRate(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-900 text-white rounded-xl space-y-1.5 text-xs">
              <div className="flex justify-between text-slate-300">
                <span>
                  {pickLang(currentLanguage, {
                    ur: 'فی لیٹر حتمی ریٹ:',
                    sd: 'في ليٽر حتمي ريٽ:',
                    pa: 'فی لیٹر حتمی ریٹ:',
                    ps: 'په هر لیټر وروستی نرخ:',
                    en: 'Calculated Rate / Ltr:',
                  })}
                </span>
                <span className="font-bold text-sky-300">Rs. {calculatedMilkRate.toFixed(1)}</span>
              </div>
              <div className="flex justify-between items-center font-bold text-emerald-400 pt-1 border-t border-slate-800 text-sm">
                <span>
                  {pickLang(currentLanguage, {
                    ur: 'کل بننے والی رقم:',
                    sd: 'ڪل ادائگي:',
                    pa: 'کل رقم:',
                    ps: 'ټول مبلغ:',
                    en: 'Total Milk Payout:',
                  })}
                </span>
                <span className="text-base font-extrabold">Rs. {Math.round(totalMilkPayout).toLocaleString()}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={isSaving}
              onClick={() =>
                persistEntry(toolId, milkSupplierName.trim() || `Milk ${milkLitres}L (${milkFat}% Fat)`, {
                  litres: parseFloat(milkLitres) || 0,
                  fatPct: parseFloat(milkFat) || 0,
                  payoutPkr: Math.round(totalMilkPayout),
                })
              }
              className="w-full py-2.5 bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>{t('save', currentLanguage)}</span>
            </button>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ دودھ وصولی ریکارڈ',
                sd: 'محفوظ ٿيل کير رڪارڊ',
                pa: 'محفوظ دودھ وصولی ریکارڈ',
                ps: 'خوندي شوي د شیدو ریکارډونه',
                en: 'Saved Milk Collection Logs',
              })
            )}
          </div>
        );

      case 'trip':
      case 'drivers':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-slate-100 rounded-xl border border-slate-300">
              <h3 className="font-bold text-slate-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Truck className="w-5 h-5 text-slate-700" />
                {pickLang(currentLanguage, {
                  ur: 'ٹرپ اندراج، ڈیزل خرچہ اور خالص منافع',
                  sd: 'ٽرپ داخلا، ڊيزل خرچ ۽ خالص منافعو',
                  pa: 'ٹرپ اندراج، ڈیزل خرچہ تے خالص منافع',
                  ps: 'د سفر ثبت، ډیزل لګښت او خالصه ګټه',
                  en: 'Trip Entry, Diesel Fuel & Net Profit',
                })}
              </h3>
              <p className="text-xs text-slate-600 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'گاڑی نمبر، روٹ، کل کرایہ اور فی ٹرپ بچت محفوظ کریں۔',
                  sd: 'گاڏي نمبر، روٽ، ڪل ڪرايو ۽ في ٽرپ بچت محفوظ ڪريو.',
                  pa: 'گڈی نمبر، روٹ، کل کرایہ تے فی ٹرپ بچت محفوظ کرو.',
                  ps: 'د موټر شمېره، لاره، کرایه او د هر سفر ګټه خوندي کړئ.',
                  en: 'Log trip route, vehicle, fuel, and calculate net margin.',
                })}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'گاڑی نمبر',
                    sd: 'گاڏي نمبر',
                    pa: 'گڈی نمبر',
                    ps: 'د موټر شمېره',
                    en: 'Vehicle No',
                  })}
                </label>
                <input
                  type="text"
                  value={tripVehicle}
                  onChange={(e) => setTripVehicle(e.target.value)}
                  placeholder="e.g. TK-8842"
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'روٹ / منزل',
                    sd: 'روٽ / منزل',
                    pa: 'روٹ / منزل',
                    ps: 'لاره / منزل',
                    en: 'Route / Destination',
                  })}
                </label>
                <input
                  type="text"
                  value={tripRoute}
                  onChange={(e) => setTripRoute(e.target.value)}
                  placeholder="e.g. Lahore to Karachi"
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'کل کرایہ / فریٹ (PKR)',
                    sd: 'ڪل ڪرايو (PKR)',
                    pa: 'کل کرایہ (PKR)',
                    ps: 'ټوله کرایه (PKR)',
                    en: 'Total Freight (PKR)',
                  })}
                </label>
                <input
                  type="number"
                  value={tripFreight}
                  onChange={(e) => setTripFreight(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'ڈیزل خرچہ (PKR)',
                    sd: 'ڊيزل خرچ (PKR)',
                    pa: 'ڈیزل خرچہ (PKR)',
                    ps: 'د ډیزلو لګښت (PKR)',
                    en: 'Diesel Fuel (PKR)',
                  })}
                </label>
                <input
                  type="number"
                  value={tripDiesel}
                  onChange={(e) => setTripDiesel(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs font-bold text-rose-600"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-900 text-white rounded-xl flex justify-between items-center text-xs">
              <span>
                {pickLang(currentLanguage, {
                  ur: 'فی ٹرپ متوقع منافع:',
                  sd: 'في ٽرپ متوقع منافعو:',
                  pa: 'فی ٹرپ متوقع منافع:',
                  ps: 'د سفر اټکل شوې ګټه:',
                  en: 'Estimated Profit per Trip:',
                })}
              </span>
              <span className="text-base font-bold text-emerald-400">
                Rs. {tripEstimatedProfit.toLocaleString()}
              </span>
            </div>

            <button
              type="button"
              disabled={isSaving || !tripVehicle.trim()}
              onClick={async () => {
                await persistEntry(toolId, `${tripVehicle.trim()} (${tripRoute.trim() || 'Route'})`, {
                  vehicle: tripVehicle.trim(),
                  route: tripRoute.trim(),
                  freightPkr: parseFloat(tripFreight) || 0,
                  dieselPkr: parseFloat(tripDiesel) || 0,
                  profitPkr: tripEstimatedProfit,
                });
                setTripVehicle('');
                setTripRoute('');
              }}
              className="w-full py-2.5 bg-slate-800 hover:bg-slate-900 disabled:opacity-50 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>{t('save', currentLanguage)}</span>
            </button>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ ٹرپ ریکارڈ',
                sd: 'محفوظ ٿيل ٽرپ رڪارڊ',
                pa: 'محفوظ ٹرپ ریکارڈ',
                ps: 'خوندي شوي سفرونه',
                en: 'Saved Trip Logs',
              })
            )}
          </div>
        );

      case 'tables':
      case 'kot':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-orange-50 rounded-xl border border-orange-200">
              <h3 className="font-bold text-orange-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Flame className="w-5 h-5 text-orange-700" />
                {pickLang(currentLanguage, {
                  ur: 'ٹیبلز اسٹیٹس و کچن آرڈر (KOT)',
                  sd: 'ٽيبل اسٽيٽس ۽ ڪچن آرڊر (KOT)',
                  pa: 'ٹیبل سٹیٹس تے کچن آرڈر (KOT)',
                  ps: 'د مېزونو حالت او پخلنځي آرډر',
                  en: 'Dine-in Tables & Kitchen Order',
                })}
              </h3>
              <p className="text-xs text-orange-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'کسی بھی ٹیبل پر کلک کر کے حالت تبدیل کریں (خالی ← مصروف ← بلنگ)',
                  sd: 'ڪنهن به ٽيبل تي ڪلڪ ڪري حالت تبديل ڪريو (خالي ← مصروف ← بلنگ)',
                  pa: 'کسے وی ٹیبل تے کلک کر کے سٹیٹس بدلو (خالی ← مصروف ← بلنگ)',
                  ps: 'د حالت بدلولو لپاره په هر مېز کلیک وکړئ (تش ← بوخت ← بل)',
                  en: 'Tap any table to cycle status (Vacant → Occupied → Billing).',
                })}
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {[1, 2, 3, 4, 5, 6, 7, 8].map((tabNo) => {
                const st = tableStatuses[tabNo] || 'vacant';
                const statusLabel =
                  st === 'occupied'
                    ? pickLang(currentLanguage, { ur: 'مصروف', sd: 'مصروف', pa: 'مصروف', ps: 'بوخت', en: 'Occupied' })
                    : st === 'billing'
                    ? pickLang(currentLanguage, { ur: 'بلنگ', sd: 'بلنگ', pa: 'بلنگ', ps: 'بلینګ', en: 'Billing' })
                    : pickLang(currentLanguage, { ur: 'خالی', sd: 'خالي', pa: 'خالی', ps: 'تش', en: 'Vacant' });

                return (
                  <button
                    key={tabNo}
                    type="button"
                    onClick={() => cycleTableStatus(tabNo)}
                    className={`p-3 rounded-xl border text-center font-bold text-xs cursor-pointer transition-all active:scale-95 ${
                      st === 'occupied'
                        ? 'bg-rose-50 border-rose-300 text-rose-800'
                        : st === 'billing'
                        ? 'bg-amber-50 border-amber-300 text-amber-800'
                        : 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    }`}
                  >
                    <p className="text-xs">Table {tabNo}</p>
                    <p className="text-[10px] mt-1">{statusLabel}</p>
                  </button>
                );
              })}
            </div>
          </div>
        );

      case 'wastage':
        return (
          <div className="space-y-4">
            <div className="p-3 bg-rose-50 rounded-xl border border-rose-200">
              <h3 className="font-bold text-rose-900 flex items-center gap-2 text-sm sm:text-base font-arabic">
                <Trash2 className="w-5 h-5 text-rose-700" />
                {pickLang(currentLanguage, {
                  ur: 'ضائع شدہ مال (Wastage / Return) اندراج',
                  sd: 'ضائع ٿيل مال (Wastage) داخلا',
                  pa: 'ضائع شدہ مال (Wastage) اندراج',
                  ps: 'د ضایع شوي مال ثبتول',
                  en: 'Wastage & Spoilage Log',
                })}
              </h3>
              <p className="text-xs text-rose-800 mt-1 font-arabic">
                {pickLang(currentLanguage, {
                  ur: 'بیکری پیسٹری، پھل یا گوشت کی کٹوتی و نقصان درج کریں۔',
                  sd: 'بيڪري، ميوا يا گوشت جو نقصان ۽ ضايع ٿيل مقدار درج ڪريو.',
                  pa: 'بیکری، پھل یا گوشت دا نقصان درج کرو.',
                  ps: 'د خراب شوي یا ضایع شوي مال اندازه ولیکئ.',
                  en: 'Track damaged, expired, or trimmed items cleanly.',
                })}
              </p>
            </div>

            <div className="space-y-2.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {pickLang(currentLanguage, {
                    ur: 'آئٹم کا نام',
                    sd: 'شيءِ جو نالو',
                    pa: 'آئٹم دا ناں',
                    ps: 'د توکي نوم',
                    en: 'Item Name',
                  })}
                </label>
                <input
                  type="text"
                  placeholder={pickLang(currentLanguage, {
                    ur: 'مثلاً کیک، پف، مرغی وغیرہ',
                    sd: 'مثال: ڪيڪ، کير، گوشت',
                    pa: 'مثلاً کیک، دودھ، مرغی',
                    ps: 'لکه: کیک، شیدې، غوښه',
                    en: 'e.g. Pastry, Milk, Cuts',
                  })}
                  value={wasteItem}
                  onChange={(e) => setWasteItem(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {pickLang(currentLanguage, {
                      ur: 'ضائع شدہ مقدار (عدد / کلو)',
                      sd: 'ضائع ٿيل مقدار',
                      pa: 'ضائع مقدار',
                      ps: 'ضایع شوې اندازه',
                      en: 'Wasted Qty',
                    })}
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    placeholder="2.5"
                    value={wasteQty}
                    onChange={(e) => setWasteQty(e.target.value)}
                    className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {pickLang(currentLanguage, {
                      ur: 'تخمینی نقصان (PKR)',
                      sd: 'اندازي نقصان (PKR)',
                      pa: 'تخمینی نقصان (PKR)',
                      ps: 'اټکلي تاوان (PKR)',
                      en: 'Est. Loss (PKR)',
                    })}
                  </label>
                  <input
                    type="number"
                    placeholder="500"
                    value={wasteEstimatedLoss}
                    onChange={(e) => setWasteEstimatedLoss(e.target.value)}
                    className="w-full px-3 py-1.5 bg-slate-100 rounded-lg border border-slate-300 text-xs"
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={isSaving}
                onClick={handleLogWastage}
                className="w-full py-2.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-xl font-bold text-xs cursor-pointer"
              >
                {pickLang(currentLanguage, {
                  ur: 'ضائع شدہ مال محفوظ کریں',
                  sd: 'ضائع ٿيل مال محفوظ ڪريو',
                  pa: 'ضائع شدہ مال محفوظ کرو',
                  ps: 'ضایع شوی مال خوندي کړئ',
                  en: 'Log Wastage',
                })}
              </button>
            </div>

            {renderSavedEntriesList(
              pickLang(currentLanguage, {
                ur: 'محفوظ شدہ ضائع مال کا ریکارڈ',
                sd: 'ضائع ٿيل مال جو رڪارڊ',
                pa: 'ضائع مال دا ریکارڈ',
                ps: 'د ضایع شوي مال ریکارډ',
                en: 'Wastage Log History',
              })
            )}
          </div>
        );

      default:
        return (
          <div className="space-y-4">
            <div className="p-4 text-center text-slate-600 font-arabic text-sm bg-slate-50 rounded-xl border border-slate-200">
              <Sparkles className="w-8 h-8 text-amber-500 mx-auto mb-2" />
              <p>
                {pickLang(currentLanguage, {
                  ur: `ٹول "${toolId}" آپ کے کاروبار کے لیے فعال ہے۔ یہاں فوری نوٹ یا ریکارڈ محفوظ کریں:`,
                  sd: `اوزار "${toolId}" توهان جي ڪاروبار لاءِ تيار آهي. هتي نوٽ محفوظ ڪريو:`,
                  pa: `ٹول "${toolId}" تہاڈے کاروبار لئی فعال اے۔ ایتھے نوٹ محفوظ کرو:`,
                  ps: `دا وسیله "${toolId}" ستاسو د کاروبار لپاره فعاله ده. دلته یادداښت خوندي کړئ:`,
                  en: `Tool "${toolId}" is active for your business. Save a quick note or record below:`,
                })}
              </p>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={customToolNote}
                onChange={(e) => setCustomToolNote(e.target.value)}
                placeholder={t('notesLabel', currentLanguage)}
                className="flex-1 px-3 py-2 bg-slate-100 rounded-xl border border-slate-300 text-xs"
              />
              <button
                type="button"
                disabled={isSaving || !customToolNote.trim()}
                onClick={async () => {
                  await persistEntry(toolId, customToolNote.trim(), { note: customToolNote.trim() });
                  setCustomToolNote('');
                }}
                className="px-4 py-2 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-xl font-bold text-xs cursor-pointer"
              >
                {t('save', currentLanguage)}
              </button>
            </div>
            {renderSavedEntriesList(t('notesLabel', currentLanguage))}
          </div>
        );
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 z-50 animate-in fade-in duration-200">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
            <h2 className="text-base font-bold text-slate-900 font-arabic truncate">
              {profile.businessName} — {t('tools', currentLanguage)}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Status Notification */}
        {statusNotice && (
          <div
            className={`mx-5 mt-3 p-2.5 rounded-xl text-xs font-semibold flex items-center gap-2 border ${
              statusNotice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : statusNotice.type === 'error'
                ? 'bg-rose-50 border-rose-200 text-rose-800'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            {statusNotice.type === 'error' ? <AlertTriangle className="w-4 h-4 shrink-0" /> : <Check className="w-4 h-4 shrink-0" />}
            <span>{statusNotice.text}</span>
          </div>
        )}

        {/* Modal Body */}
        <div className="p-5 overflow-y-auto flex-1">{renderContent()}</div>

        {/* Modal Footer */}
        <div className="px-5 py-3 border-t border-slate-100 bg-slate-50 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors shadow-sm cursor-pointer"
          >
            {t('close', currentLanguage)}
          </button>
        </div>
      </div>
    </div>
  );
};
