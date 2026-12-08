import React, { useState } from 'react';
import { Lock, ShieldCheck, X } from 'lucide-react';
import { useBusiness } from '../context/BusinessContext';
import { pickLang } from '../i18n/translations';

export const ShopPinPromptModal: React.FC = () => {
  const {
    pinPromptBusinessId,
    submitShopPinUnlock,
    dismissShopPinPrompt,
    profile,
  } = useBusiness();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!pinPromptBusinessId) return null;

  const lang = profile.preferredLanguage || 'ur';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin.trim() || pin.trim().length < 4) {
      setError(
        pickLang(lang, {
          ur: 'کم از کم 4 ہندسوں کا سیکیورٹی پن درج کریں۔',
          sd: 'گهٽ ۾ گهٽ 4 انگن جو سيڪيورٽي پن درج ڪريو.',
          pa: 'گھٹ توں گھٹ 4 ہندسیاں دا سیکیورٹی پن درج کرو.',
          ps: 'لږ تر لږه 4 عدده امنیتي پین ولیکئ.',
          en: 'Please enter your 4+ digit security PIN.',
        })
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    const res = await submitShopPinUnlock(pin.trim());
    setSubmitting(false);
    if (!res.success) {
      setError(res.error || 'Wrong PIN');
    } else {
      setPin('');
    }
  };

  return (
    <div
      id="shop-pin-unlock-modal"
      className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs"
    >
      <div className="bg-white w-full max-w-sm rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
        <div className="bg-[#0a2e2a] text-white p-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Lock className="w-5 h-5 text-[#00f2ad]" />
            <h3 className="font-bold text-sm">
              {pickLang(lang, {
                ur: 'دکان سیکیورٹی پن درکار ہے',
                sd: 'دڪان سيڪيورٽي پن گهربل آهي',
                pa: 'دکان سیکیورٹی پن چاہیدا اے',
                ps: 'د هټۍ امنیتي پین اړین دی',
                en: 'Shop Security PIN Required',
              })}
            </h3>
          </div>
          <button
            type="button"
            onClick={dismissShopPinPrompt}
            className="text-white/70 hover:text-white p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3 text-xs">
          <p className="text-slate-600 leading-relaxed">
            {pickLang(lang, {
              ur: 'کلاؤڈ سنک اور محفوظ ریکارڈز تک رسائی کے لیے اپنا سیکیورٹی پن درج کریں۔',
              sd: 'ڪلائوڊ سنڪ ۽ محفوظ رڪارڊز تائين رسائي لاءِ پنهنجو سيڪيورٽي پن درج ڪريو.',
              pa: 'کلاؤڈ سنک تے محفوظ ریکارڈز لئی اپنا سیکیورٹی پن درج کرو.',
              ps: 'کلاوډ همغږۍ او خوندي اسنادو ته د لاسرسي لپاره خپل پین ولیکئ.',
              en: 'Enter your shop owner PIN to authorize cloud sync and protected APIs.',
            })}
          </p>

          {error && (
            <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-semibold">
              {error}
            </div>
          )}

          <input
            type="password"
            maxLength={8}
            dir="ltr"
            autoFocus
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder="••••"
            className="w-full text-center tracking-[0.5em] text-xl font-bold py-2.5 border border-slate-300 rounded-xl focus:outline-hidden focus:border-emerald-600"
          />

          <div className="flex items-center gap-2 pt-1">
            <button
              type="submit"
              disabled={submitting}
              className="flex-1 py-2.5 bg-[#0a2e2a] hover:bg-[#0d3b36] text-[#00f2ad] font-bold rounded-xl flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>
                {submitting
                  ? pickLang(lang, { ur: 'تصدیق...', sd: 'تصديق...', pa: 'تصدیق...', ps: 'تایید...', en: 'Verifying...' })
                  : pickLang(lang, { ur: 'تصدیق کریں', sd: 'تصديق ڪريو', pa: 'تصدیق کرو', ps: 'تایید کړئ', en: 'Unlock' })}
              </span>
            </button>
            <button
              type="button"
              onClick={dismissShopPinPrompt}
              className="px-3 py-2.5 border border-slate-300 text-slate-600 rounded-xl font-semibold cursor-pointer"
            >
              {pickLang(lang, { ur: 'آف لائن جاری رکھیں', sd: 'آف لائن هلايو', pa: 'آف لائن جاری رکھو', ps: 'آفلاین دوام', en: 'Stay Local' })}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
