import React, { useState } from 'react';
import { WifiOff, RefreshCw, AlertTriangle, Check, Trash2, ChevronDown, ChevronUp } from 'lucide-react';
import { useBusiness } from '../context/BusinessContext';
import { t, pickLang } from '../i18n/translations';

export const OfflineIndicator: React.FC = () => {
  const {
    isOnline,
    profile,
    syncStatus,
    triggerSyncNow,
    resolveSyncConflictItem,
  } = useBusiness();
  const [showConflicts, setShowConflicts] = useState(false);

  const lang = profile.preferredLanguage || 'ur';
  const hasPending = syncStatus.pendingCount > 0;
  const hasConflicts = syncStatus.conflictCount > 0;

  if (isOnline && !hasPending && !hasConflicts && !syncStatus.isSyncing) {
    return null;
  }

  return (
    <div id="offline-status-banner" className="sticky top-0 z-50 transition-all shadow-sm">
      {!isOnline && (
        <div className="bg-amber-500 text-slate-900 px-3 sm:px-4 py-1.5 text-xs font-medium flex flex-wrap items-center justify-center gap-2 border-b border-amber-600">
          <WifiOff className="w-3.5 h-3.5 animate-pulse shrink-0" />
          <span>{t('offlineNotice', lang)}</span>
          {hasPending && (
            <span className="bg-slate-900/15 px-2 py-0.5 rounded-full font-bold text-[11px]">
              {syncStatus.pendingCount}{' '}
              {pickLang(lang, {
                ur: 'قطار میں',
                sd: 'قطار ۾',
                pa: 'قطار وچ',
                ps: 'په کتار کې',
                en: 'queued',
              })}
            </span>
          )}
        </div>
      )}

      {isOnline && (hasPending || syncStatus.isSyncing || hasConflicts) && (
        <div
          className={`px-3 sm:px-4 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2 border-b ${
            hasConflicts
              ? 'bg-rose-50 text-rose-900 border-rose-200'
              : 'bg-emerald-50 text-emerald-950 border-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <RefreshCw
              className={`w-3.5 h-3.5 shrink-0 ${
                syncStatus.isSyncing ? 'animate-spin text-emerald-700' : 'text-emerald-700'
              }`}
            />
            {syncStatus.isSyncing ? (
              <span className="font-bold">
                {pickLang(lang, {
                  ur: 'آف لائن ڈیٹا کلاؤڈ سے سنک ہو رہا ہے...',
                  sd: 'آف لائن ڊيٽا ڪلائوڊ سان سنڪ ٿي رهيو آهي...',
                  pa: 'آف لائن ڈیٹا کلاؤڈ نال سنک ہو رہیا اے...',
                  ps: 'آفلاین معلومات له کلاوډ سره همغږي کېږي...',
                  en: 'Syncing offline records with server...',
                })}
              </span>
            ) : hasPending ? (
              <span className="font-semibold">
                {syncStatus.pendingCount}{' '}
                {pickLang(lang, {
                  ur: 'تبدیلیاں سنک کے لیے باقی ہیں',
                  sd: 'تبديليون سنڪ لاءِ باقي آهن',
                  pa: 'تبدیلیاں سنک لئی باقی نیں',
                  ps: 'بدلونونه همغږۍ ته انتظار باسي',
                  en: 'pending offline record(s) ready to sync',
                })}
              </span>
            ) : null}

            {hasConflicts && (
              <button
                type="button"
                onClick={() => setShowConflicts((v) => !v)}
                className="inline-flex items-center gap-1 bg-rose-600 text-white px-2.5 py-0.5 rounded-full text-[11px] font-bold cursor-pointer"
              >
                <AlertTriangle className="w-3 h-3" />
                <span>
                  {syncStatus.conflictCount}{' '}
                  {pickLang(lang, {
                    ur: 'تصادم (جائزہ لیں)',
                    sd: 'تکرار (جائزو وٺو)',
                    pa: 'تصادم (جائزہ لوو)',
                    ps: 'ستونزه (بیاکتنه)',
                    en: 'Sync Conflict(s)',
                  })}
                </span>
                {showConflicts ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {hasPending && (
              <button
                id="btn-sync-now"
                type="button"
                disabled={syncStatus.isSyncing}
                onClick={() => triggerSyncNow()}
                className="px-2.5 py-1 rounded-lg bg-[#0a2e2a] hover:bg-[#0d3b36] text-[#00f2ad] font-bold text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${syncStatus.isSyncing ? 'animate-spin' : ''}`} />
                <span>
                  {pickLang(lang, {
                    ur: 'ابھی سنک کریں',
                    sd: 'هاڻي سنڪ ڪريو',
                    pa: 'ہنے سنک کرو',
                    ps: 'اوس همغږی کړئ',
                    en: 'Sync Now',
                  })}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {showConflicts && hasConflicts && (
        <div className="bg-white border-b border-rose-200 px-3 sm:px-4 py-2.5 text-xs space-y-2 max-h-56 overflow-y-auto">
          {syncStatus.conflicts.map((conf) => (
            <div
              key={conf.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-rose-50 border border-rose-200"
            >
              <div className="min-w-0 flex-1">
                <div className="font-bold text-rose-900 uppercase text-[10px]">
                  {conf.itemType} • HTTP {conf.statusCode}
                </div>
                <div className="text-rose-800 text-[11px] truncate">{conf.reason}</div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => resolveSyncConflictItem(conf.id, 'retry')}
                  className="px-2 py-1 rounded bg-emerald-700 text-white text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Check className="w-3 h-3" />
                  <span>{pickLang(lang, { ur: 'دوبارہ کوشش', sd: 'ٻيهر ڪوشش', pa: 'دوبارہ کوشش', ps: 'بیا هڅه', en: 'Retry' })}</span>
                </button>
                <button
                  type="button"
                  onClick={() => resolveSyncConflictItem(conf.id, 'discard')}
                  className="px-2 py-1 rounded bg-white border border-rose-300 text-rose-700 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>{pickLang(lang, { ur: 'ختم کریں', sd: 'ختم ڪريو', pa: 'ختم کرو', ps: 'لرې کړئ', en: 'Discard' })}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
