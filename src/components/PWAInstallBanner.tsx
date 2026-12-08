import React, { useState } from 'react';
import { Download, Smartphone, CheckCircle2, X, Share } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { useBusiness } from '../context/BusinessContext';
import { t } from '../i18n/translations';

export const PWAInstallBanner: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const { profile } = useBusiness();
  const lang = profile.preferredLanguage || 'ur';
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem('asanibiz_pwa_banner_dismissed') === '1';
    } catch {
      return false;
    }
  });

  if (isInstalled || dismissed) return null;
  if (!isInstallable && !isIOS) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem('asanibiz_pwa_banner_dismissed', '1');
    } catch {
      // ignore storage error
    }
  };

  return (
    <div
      id="pwa-install-banner"
      className="bg-gradient-to-r from-[#052e16] via-[#0f172a] to-[#052e16] text-white border border-[#d4af37]/40 rounded-2xl p-3 sm:p-4 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-start sm:items-center gap-3 min-w-0">
        <div className="w-10 h-10 rounded-xl bg-[#d4af37]/20 border border-[#d4af37]/50 flex items-center justify-center shrink-0">
          <Smartphone className="w-5 h-5 text-[#d4af37]" />
        </div>
        <div className="min-w-0">
          <div className="text-xs sm:text-sm font-black text-[#d4af37] font-arabic truncate">
            {t('pwaInstallTitle', lang)}
          </div>
          <p className="text-[11px] sm:text-xs text-slate-200 font-arabic mt-0.5">
            {isIOS && !isInstallable ? t('pwaIosGuide', lang) : t('pwaInstallSubtitle', lang)}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0 justify-end">
        {isInstallable ? (
          <button
            id="pwa-banner-install-btn"
            type="button"
            onClick={() => install()}
            className="px-3.5 py-2 rounded-xl bg-[#d4af37] hover:bg-[#f3e5ab] text-[#052e16] text-xs font-black flex items-center gap-1.5 shadow-sm transition-all active:scale-95 cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>{t('pwaInstallBtn', lang)}</span>
          </button>
        ) : (
          <span className="inline-flex items-center gap-1 text-[11px] text-amber-200 bg-white/10 px-2.5 py-1.5 rounded-lg">
            <Share className="w-3.5 h-3.5" />
            <span>Add to Home Screen</span>
          </span>
        )}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss install prompt"
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};

export const PWAInstallStatusButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const { profile } = useBusiness();
  const lang = profile.preferredLanguage || 'ur';

  if (isInstalled) {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-100 text-emerald-800 text-xs font-bold border border-emerald-200">
        <CheckCircle2 className="w-4 h-4" />
        <span>{t('pwaInstalledBadge', lang)}</span>
      </span>
    );
  }

  if (isInstallable) {
    return (
      <button
        id="settings-pwa-install-btn"
        type="button"
        onClick={() => install()}
        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#052e16] hover:bg-[#083c1d] text-[#d4af37] border border-[#d4af37]/40 text-xs font-black transition-all active:scale-95 cursor-pointer"
      >
        <Download className="w-4 h-4" />
        <span>{t('pwaInstallBtn', lang)}</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <p className="text-xs text-slate-600 font-arabic bg-slate-100 px-3 py-2 rounded-xl border border-slate-200">
        {t('pwaIosGuide', lang)}
      </p>
    );
  }

  return null;
};
