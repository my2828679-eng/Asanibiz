import React, { useState, useRef, useEffect } from 'react';
import {
  Sparkles,
  X,
  Mic,
  MicOff,
  Send,
  Volume2,
  Check,
  AlertTriangle,
  Receipt,
  BookOpen,
  Boxes,
  RotateCcw,
  Zap,
  MessageCircle,
  Copy,
  ExternalLink,
  ShieldCheck,
  Paperclip,
  Camera,
  Image as ImageIcon,
  FileText,
  Plus,
  Trash2,
  Eye,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import { useBusiness } from '../context/BusinessContext';
import { useVoiceAssistant } from '../hooks/useVoiceAssistant';
import { t, LANGUAGES, pickLang } from '../i18n/translations';
import { AIMunshiMessage } from '../types';
import { routeUserRequest } from '../services/aiMunshiRouter';
import { aiMunshiSessionStore } from '../services/aiMunshiContextStore';
import { openManualWhatsApp } from '../services/whatsappShare';
import { apiFetch, deleteR2File, fetchProtectedR2ObjectUrl } from '../services/apiClient';
import {
  prepareDocumentAttachment,
  type PreparedDocumentAttachment,
  type AttachmentSourceChannel,
} from '../utils/documentUploadHelper';
import type { DocumentReviewPayload } from '../platform/documentService';

export const AIMunshiDrawer: React.FC = () => {
  const {
    isAIMunshiOpen,
    setIsAIMunshiOpen,
    aiMunshiUnreadAlertCount,
    refreshAIMunshiUnreadAlertCount,
    profile,
    products,
    invoices,
    customers,
    suppliers,
    expenses,
    purchases,
    khataTransactions,
    isOnline,
    createInvoice,
    recordKhataTransaction,
    addExpense,
    adjustStock,
    loadInitialData,
    setActiveView,
    activeView,
    setPendingPOSSale,
  } = useBusiness();

  const lang = profile.preferredLanguage || 'ur';
  const businessId = profile?.id || 'biz_default';

  const [inputMessage, setInputMessage] = useState('');
  const [messages, setMessages] = useState<AIMunshiMessage[]>([
    {
      id: 'm_init',
      sender: 'munshi',
      text: t('munshiGreeting', profile.preferredLanguage),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    },
  ]);
  const [isLoading, setIsLoading] = useState(false);
  const [isXrayLoading, setIsXrayLoading] = useState(false);
  const [executingActionIds, setExecutingActionIds] = useState<string[]>([]);
  const executingActionIdsRef = useRef<Set<string>>(new Set());
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Paperclip & Document Attachment State
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [pendingAttachment, setPendingAttachment] = useState<PreparedDocumentAttachment | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [activeAttachedDocument, setActiveAttachedDocument] = useState<DocumentReviewPayload | null>(null);
  const [duplicateOverrides, setDuplicateOverrides] = useState<Record<string, boolean>>({});
  const [savingDocMsgId, setSavingDocMsgId] = useState<string | null>(null);
  const [docPreviewModal, setDocPreviewModal] = useState<{
    filename: string;
    mimeType: string;
    objectUrl: string;
  } | null>(null);

  const cameraAttachRef = useRef<HTMLInputElement | null>(null);
  const galleryAttachRef = useRef<HTMLInputElement | null>(null);
  const docAttachRef = useRef<HTMLInputElement | null>(null);

  // Auto-scroll
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isLoading]);

  const lastMemoryMessageIdRef = useRef<string>('');
  useEffect(() => {
    const latest = messages[messages.length - 1];
    if (!latest || latest.id === lastMemoryMessageIdRef.current) return;
    aiMunshiSessionStore.appendTurn(businessId, latest.sender === 'munshi' ? 'assistant' : 'user', latest.text);
    lastMemoryMessageIdRef.current = latest.id;
  }, [messages, businessId]);



  // Voice Assistant Hook
  const handleSpeechResult = (spokenText: string) => {
    if (spokenText.trim()) {
      handleSendMessage(spokenText);
    }
  };

  const clarificationAttemptsRef = useRef<number>(0);

  const {
    isListening,
    isSpeaking,
    isHandsFree,
    transcript,
    supported: voiceSupported,
    startListening,
    stopListening,
    toggleHandsFree,
    speakText,
  } = useVoiceAssistant(profile.preferredLanguage, handleSpeechResult);

  // Snapshot context to send to server-side Workers AI
  const prepareContextData = () => {
    const today = new Date().toISOString().split('T')[0];
    const todayInvoices = invoices.filter((i) => i.createdAt.startsWith(today));
    const todaySales = todayInvoices.reduce((sum, i) => sum + i.totalAmount, 0);

    const todayExpensesList = expenses.filter((e) => e.date.startsWith(today));
    const todayExpenses = todayExpensesList.reduce((sum, e) => sum + e.amount, 0);

    const lowStockItems = products.filter((p) => p.quantity <= p.lowStockThreshold);
    const totalCustomerOutstanding = customers.reduce((sum, c) => sum + Math.max(0, c.currentBalance), 0);
    const totalSupplierPayable = suppliers.reduce((sum, s) => sum + Math.max(0, s.payableBalance), 0);

    return {
      todaySales,
      todayExpenses,
      totalProducts: products.length,
      lowStockItems: lowStockItems.slice(0, 5).map((p) => ({ name: p.name, qty: p.quantity, threshold: p.lowStockThreshold })),
      totalCustomerOutstanding,
      totalSupplierPayable,
      customersSample: customers.slice(0, 5).map((c) => ({ id: c.id, name: c.name, balance: c.currentBalance })),
      productsSample: products.slice(0, 5).map((p) => ({ id: p.id, name: p.name, price: p.sellingPrice, qty: p.quantity })),
    };
  };

  const runBusinessXray = async () => {
    if (!isOnline || isXrayLoading) return;
    setIsXrayLoading(true);
    try {
      const [response, inboxResponse] = await Promise.all([
        apiFetch('/api/ai-munshi/business-xray', { method: 'GET', businessId, headers: { 'Content-Type': 'application/json' } }),
        apiFetch('/api/ai-munshi/notifications', { method: 'GET', businessId, headers: { 'Content-Type': 'application/json' } }),
      ]);
      const data = await response.json();
      const inbox = inboxResponse.ok ? await inboxResponse.json() : { unreadCount: 0 };
      if (!response.ok || !data.success) throw new Error(data.error || 'Business analysis failed');
      const lines = (data.insights || []).slice(0, 8).map((item: any, index: number) =>
        `${index + 1}. ${item.severity === 'high' ? '🔴' : item.severity === 'medium' ? '🟠' : 'ℹ️'} ${item.title}\n${item.detail}\nاگلا قدم: ${item.recommendedAction}`
      );
      const summary = data.summary || {};
      const report = `📊 Business X-Ray\nمحفوظ الرٹس: ${Number(inbox.unreadCount || 0)} نئے\nحالت: ${data.health === 'attention_required' ? 'فوری توجہ درکار' : data.health === 'watch' ? 'نظر رکھیں' : 'بظاہر مستحکم'}\nکل سیلز: Rs. ${Number(summary.totalSalesPkr || 0).toLocaleString('en-PK')} | آج کی سیلز: Rs. ${Number(summary.todaySalesPkr || 0).toLocaleString('en-PK')}\nکسٹمر ادھار: Rs. ${Number(summary.totalCustomerUdhaarPkr || 0).toLocaleString('en-PK')} | دستیاب کیش: Rs. ${Number(summary.totalLiquidCashPkr || 0).toLocaleString('en-PK')}\nمجموعی منافع: Rs. ${Number(summary.grossProfitPkr || summary.estimatedGrossProfitPkr || 0).toLocaleString('en-PK')} | خالص منافع: Rs. ${Number(summary.netProfitPkr || 0).toLocaleString('en-PK')}\nنیٹ ورتھ: Rs. ${Number(summary.netWorthPkr || 0).toLocaleString('en-PK')} | اسٹاک + ادھار میں پھنسا سرمایہ: Rs. ${Number(summary.tiedUpCapitalPkr || 0).toLocaleString('en-PK')}\n\n${lines.length ? lines.join('\n\n') : 'فی الحال کوئی اہم مسئلہ نہیں ملا۔'}\n\nنوٹ: یہ رپورٹ موجودہ ریکارڈز پر مبنی ہے؛ کوئی رقم تبدیل یا کارروائی خودکار طور پر نہیں کی گئی۔`;
      setMessages((prev) => [...prev, { id: 'xray_' + Date.now(), sender: 'munshi', text: report,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
      const unreadIds = (inbox.notifications || []).filter((alert: any) => !alert.acknowledged_at).map((alert: any) => alert.id);
      if (unreadIds.length) {
        try {
          await apiFetch('/api/ai-munshi/notifications/acknowledge', { method: 'POST', businessId,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alertIds: unreadIds }) });
          await refreshAIMunshiUnreadAlertCount();
        } catch { /* The alerts remain unread if acknowledgement cannot be saved. */ }
      }
    } catch (error: any) {
      setMessages((prev) => [...prev, { id: 'xray_err_' + Date.now(), sender: 'munshi',
        text: `Business X-Ray ابھی مکمل نہیں ہو سکا: ${error?.message || 'Network error'}`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
    } finally { setIsXrayLoading(false); }
  };

  const handleSelectAttachment = async (
    e: React.ChangeEvent<HTMLInputElement>,
    sourceChannel: AttachmentSourceChannel
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setShowAttachMenu(false);
    setAttachmentError(null);
    if (!file) return;

    try {
      const prepared = await prepareDocumentAttachment(file, sourceChannel);
      setPendingAttachment(prepared);
    } catch (err: any) {
      setAttachmentError(err?.message || 'Unable to prepare attached file.');
    }
  };

  const handleOpenOriginalDocPreview = async (r2Key: string, filename: string, mimeType: string) => {
    const objUrl = await fetchProtectedR2ObjectUrl(r2Key, businessId);
    if (!objUrl) {
      setAttachmentError(
        pickLang(lang, {
          ur: 'اصل دستاویز کھولنے میں مسئلہ آیا۔',
          sd: 'اصل دستاويز کولڻ ۾ مسئلو آيو.',
          pa: 'اصل دستاویز کھولن وچ مسئلہ آیا.',
          ps: 'د اصلي سند په پرانیستلو کې ستونزه راغله.',
          en: 'Unable to load original document preview.',
        })
      );
      return;
    }
    setDocPreviewModal({ filename, mimeType, objectUrl: objUrl });
  };

  const closeDocPreviewModal = () => {
    if (docPreviewModal?.objectUrl) {
      URL.revokeObjectURL(docPreviewModal.objectUrl);
    }
    setDocPreviewModal(null);
  };

  const updateDocumentReviewInMessage = (
    messageId: string,
    updater: (rev: NonNullable<AIMunshiMessage['documentReview']>) => NonNullable<AIMunshiMessage['documentReview']>
  ) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId || !m.documentReview) return m;
        const nextRev = updater(m.documentReview);
        const subtotal = Math.round(
          nextRev.items.reduce((s, it) => s + (Number(it.quantity) || 0) * (Number(it.rate) || 0), 0) * 100
        ) / 100;
        const totalAmount = Math.max(0, Math.round((subtotal - (Number(nextRev.discount) || 0) + (Number(nextRev.tax) || 0)) * 100) / 100);
        return {
          ...m,
          documentReview: {
            ...nextRev,
            subtotal,
            totalAmount,
            hasMathDiscrepancy:
              nextRev.aiReportedTotal !== null &&
              nextRev.aiReportedTotal !== undefined &&
              totalAmount > 0 &&
              Math.abs(nextRev.aiReportedTotal - totalAmount) > 1,
          },
        };
      })
    );
  };

  const handleCommitReviewedDocument = async (messageId: string) => {
    const targetMsg = messages.find((m) => m.id === messageId);
    const rev = targetMsg?.documentReview;
    if (!rev || rev.status !== 'pending') return;

    const allowDuplicateOverride = Boolean(duplicateOverrides[messageId]);
    if (rev.duplicateWarning?.isDuplicate && !allowDuplicateOverride) {
      setAttachmentError(
        pickLang(lang, {
          ur: 'ڈپلیکیٹ بل کا انتباہ فعال ہے! اگر واقعی دوبارہ محفوظ کرنا ہے تو اوپر Override باکس پر ٹِک لگائیں۔',
          sd: 'ڊپليڪيٽ بل جو خبردار فعال آهي! جيڪڏهن پڪ آهي ته مٿي Override باڪس چيڪ ڪريو.',
          pa: 'ڈپلیکیٹ بل دی وارننگ آن اے! جے واقعی دوبارہ سیو کرنا اے تاں اتے Override باکس ٹک کرو.',
          ps: 'د دوه ګوني بل خبرداری فعال دی! که بیا هم خوندي کوئ نو د Override بکس نښه کړئ.',
          en: 'Duplicate warning is active. Check the duplicate override box to force save.',
        })
      );
      return;
    }

    setSavingDocMsgId(messageId);
    setAttachmentError(null);
    try {
      const res = await apiFetch('/api/ai-munshi/commit-document', {
        method: 'POST',
        businessId,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attachmentId: rev.attachmentId,
          userApproved: true,
          allowDuplicateOverride,
          documentType: rev.documentType,
          partyType: rev.partyType,
          partyId: rev.matchedPartyId || undefined,
          partyName: rev.partyName,
          partyPhone: rev.partyPhone,
          invoiceNumber: rev.invoiceNumber,
          date: rev.date,
          paymentMethod: rev.paymentMethod,
          paidAmount: Number(rev.paidAmount),
          discount: Number(rev.discount) || 0,
          tax: Number(rev.tax) || 0,
          totalAmount: rev.totalAmount,
          notes: rev.notes,
          createdBy: profile.ownerName || 'Owner (AI Munshi Paperclip)',
          items: rev.items.map((it) => ({
            name: it.name,
            quantity: Number(it.quantity) || 1,
            unit: it.unit || 'unit',
            rate: Number(it.rate) || 0,
            matchedProductId: it.matchedProductId || undefined,
            createNewProduct: Boolean(it.createNewProduct),
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to save reviewed document.');
      }

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.documentReview
            ? {
                ...m,
                documentReview: {
                  ...m.documentReview,
                  status: 'saved',
                  savedSummary: data.summary,
                  savedEntityId: data.entityId,
                },
              }
            : m
        )
      );

      if (loadInitialData) {
        await loadInitialData();
      }
    } catch (err: any) {
      setAttachmentError(err?.message || 'Document commit failed.');
    } finally {
      setSavingDocMsgId(null);
    }
  };

  const handlePrintSavedDocument = (rawText: string, filename: string) => {
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      setAttachmentError('PDF بنانے کے لیے browser میں pop-ups کی اجازت دیں۔');
      return;
    }
    const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch] || ch));
    printWindow.document.open();
    printWindow.document.write(`<!doctype html><html lang="ur"><head><meta charset="utf-8"><title>${escapeHtml(filename)}</title><style>body{font-family:Arial,sans-serif;padding:28px;color:#172033}h1{font-size:20px;border-bottom:1px solid #cbd5e1;padding-bottom:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.8 Arial,sans-serif}</style></head><body><h1>${escapeHtml(filename)}</h1><pre>${escapeHtml(rawText)}</pre><script>window.onload=()=>window.print()</script></body></html>`);
    printWindow.document.close();
  };

  const handleDiscardReviewedDocument = async (messageId: string) => {
    const targetMsg = messages.find((m) => m.id === messageId);
    const rev = targetMsg?.documentReview;
    if (!rev) return;

    if (rev.r2Key && !rev.r2Key.startsWith('no-r2/')) {
      await deleteR2File(rev.r2Key, businessId).catch(() => {});
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId && m.documentReview
          ? {
              ...m,
              documentReview: {
                ...m.documentReview,
                status: 'discarded',
              },
            }
          : m
      )
    );
    if (activeAttachedDocument?.attachmentId === rev.attachmentId) {
      setActiveAttachedDocument(null);
    }
  };

  const handleSendMessage = async (msgText: string) => {
        const _t = String(msgText || '').trim();
        
        // SMART UDHAAR LOGIC (Finds or Creates Customer First)
        const udhaarMatch = _t.match(/([a-zA-Z\u0600-\u06FF\s]+)\s*ko\s*(\d+)\s*(?:ka|ki|ke)?\s*(?:udhaar|udhar|ادھار)/i);
        if (udhaarMatch) {
            const cName = udhaarMatch[1].trim();
            const amt = parseInt(udhaarMatch[2]);
            setMessages(prev => [...prev, { id: 'sys_' + Date.now(), sender: 'munshi', text: `جناب، ${cName} کا ${amt} روپے ادھار ڈیٹا بیس میں محفوظ کر رہا ہوں...`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            
            fetch('/api/customers')
            .then(res => res.json())
            .then(data => {
                const customers = data.customers || data || [];
                let customer = customers.find(c => (c.name || '').toLowerCase() === cName.toLowerCase());
                if (customer) return customer;
                return fetch('/api/customers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: cName, phone: '' })
                }).then(r => r.json());
            })
            .then(customerData => {
                const customerId = customerData.id || (customerData.customer && customerData.customer.id);
                if (!customerId) throw new Error('Customer ID not found');
                
                return fetch('/api/financial/customer-payment', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ customerId: customerId, customerName: cName, amountPkr: amt, paymentMethod: 'Credit', notes: 'Added via AI Munshi' })
                });
            })
            .then(async res => {
                if (res.ok) {
                    setMessages(prev => [...prev, { id: 'res_' + Date.now(), sender: 'munshi', text: `✅ کامیابی! ${cName} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                } else {
                    const err = await res.json();
                    setMessages(prev => [...prev, { id: 'err_' + Date.now(), sender: 'munshi', text: `⚠️ معذرت، ادھار محفوظ نہیں ہو سکا۔ وجہ: ${err.error || 'API Error'}`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                }
            })
            .catch(e => {
                setMessages(prev => [...prev, { id: 'err_' + Date.now(), sender: 'munshi', text: `⚠️ نیٹ ورک ایرر: ${e.message}`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            });
            return;
        }
    

        setMessages(prev => [...prev, { id: 'sys_' + Date.now(), sender: 'munshi', text: `جناب، ${cName} کا ${amt} روپے ادھار ڈیٹا بیس میں محفوظ کر رہا ہوں...`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            
            // Step 1: Get customers and find or create
            fetch('/api/customers')
            .then(res => res.json())
            .then(data => {
                const customers = data.customers || data || [];
                let customer = customers.find(c => (c.name || '').toLowerCase() === cName.toLowerCase());
                if (customer) return customer;
                return fetch('/api/customers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: cName, phone: '' })
                }).then(r => r.json());
            })
            .then(customerData => {
                const customerId = customerData.id || (customerData.customer && customerData.customer.id);
                if (!customerId) throw new Error('Customer ID not found');
                
                // Step 2: Record the payment
                return fetch('/api/financial/customer-payment', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ customerId: customerId, customerName: cName, amountPkr: amt, paymentMethod: 'Credit', notes: 'Added via AI Munshi' })
                });
            })
            .then(async res => {
                if (res.ok) {
                    setMessages(prev => [...prev, { id: 'res_' + Date.now(), sender: 'munshi', text: `✅ کامیابی! ${cName} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                } else {
                    const err = await res.json();
                    setMessages(prev => [...prev, { id: 'err_' + Date.now(), sender: 'munshi', text: `⚠️ معذرت، ادھار محفوظ نہیں ہو سکا۔ وجہ: ${err.error || 'API Error'}`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                }
            })
            .catch(e => {
                setMessages(prev => [...prev, { id: 'err_' + Date.now(), sender: 'munshi', text: `⚠️ نیٹ ورک ایرر: ${e.message}`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            });
            return;
        }
    

        setMessages(prev => [...prev, { id: 'm1', sender: 'munshi', text: `جناب، ${name} کا ${amt} روپے ادھار ڈیٹا بیس میں محفوظ کر رہا ہوں...`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            fetch('/api/financial/customer-payment', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ customerName: name, amountPkr: amt, paymentMethod: 'Credit', notes: 'Added via AI Munshi' })
            }).then(async r => {
                if (r.ok) {
                    setMessages(prev => [...prev, { id: 'm2', sender: 'munshi', text: `✅ کامیابی! ${name} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                } else {
                    const e = await r.json();
                    setMessages(prev => [...prev, { id: 'm3', sender: 'munshi', text: `⚠️ معذرت، ادھار محفوظ نہیں ہو سکا۔ ${e.error || ''}`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                }
            }).catch(e => {
                setMessages(prev => [...prev, { id: 'm4', sender: 'munshi', text: `⚠️ نیٹ ورک ایرر۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            });
            return;
        }

        // 2. EXPENSE LOGIC
        const expenseMatch = _t.match(/(\d+)\s*(?:ka|ki|ke)?\s*(?:kharcha|kharch|خرچ|اخراجات)/i);
        if (expenseMatch) {
            const amt = parseInt(expenseMatch[1]);
            setMessages(prev => [...prev, { id: 'm1', sender: 'munshi', text: `جناب، ${amt} روپے کا خرچہ محفوظ کر رہا ہوں...`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
            fetch('/api/expenses', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ amountPkr: amt, category: 'General', notes: 'Added via AI Munshi' })
            }).then(async r => {
                if (r.ok) {
                    setMessages(prev => [...prev, { id: 'm2', sender: 'munshi', text: `✅ کامیابی! ${amt} روپے کا خرچہ محفوظ ہو گیا۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                } else {
                    setMessages(prev => [...prev, { id: 'm3', sender: 'munshi', text: `⚠️ معذرت، خرچہ محفوظ نہیں ہو سکا۔`, timestamp: new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
                }
            }).catch(e => {});
            return;
        }
        

        
        
        const _msg = String(msgText || '').trim().toLowerCase();
        const _raw = String(msgText || '').trim();
        
        
        
        
    
    const text = msgText.trim();
    const attached = pendingAttachment;
    if ((!text && !attached) || isLoading) return;

    const effectiveText =
      text ||
      pickLang(lang, {
        ur: `منسلک دستاویز "${attached?.filename}" کا تجزیہ کریں۔`,
        sd: `لاڳاپيل دستاويز "${attached?.filename}" جو تجزيو ڪريو.`,
        pa: `نتھی کیتی دستاویز "${attached?.filename}" دا تجزیہ کرو.`,
        ps: `ضمیمه شوی سند "${attached?.filename}" تحلیل کړئ.`,
        en: `Please analyze attached document "${attached?.filename}".`,
      });

    const userTurn: AIMunshiMessage = {
      id: 'm_' + crypto.randomUUID(),
      sender: 'user',
      text: effectiveText,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      ...(attached
        ? {
            attachment: {
              filename: attached.filename,
              mimeType: attached.mimeType,
              sizeBytes: attached.sizeBytes,
              previewDataUrl: attached.previewDataUrl,
              sourceChannel: attached.sourceChannel,
            },
          }
        : {}),
    };

    setMessages((prev) => [...prev, userTurn]);
    setInputMessage('');
    setPendingAttachment(null);
    setAttachmentError(null);
    setShowAttachMenu(false);
    setIsLoading(true);

    // PAPERCLIP FLOW: Analyze scanned images transiently; retain OCR text in D1. Non-image files retain the existing storage flow.
    if (attached) {
      if (!isOnline) {
        const offlineDocTurn: AIMunshiMessage = {
          id: 'm_' + (Date.now() + 1),
          sender: 'munshi',
          text: pickLang(lang, {
            ur: 'دستاویز کی OCR جانچ اور متن محفوظ کرنے کے لیے انٹرنیٹ کنکشن درکار ہے۔ آن لائن آ کر دوبارہ کوشش کریں۔',
            sd: 'دستاويز جي OCR جانچ ۽ متن محفوظ ڪرڻ لاءِ انٽرنيٽ ضروري آهي.',
            pa: 'دستاویز دی OCR جانچ تے متن محفوظ کرن لئی انٹرنیٹ ضروری اے.',
            ps: 'د سند OCR کتنې او متن خوندي کولو لپاره انټرنیټ اړین دی.',
            en: 'An internet connection is required to run document OCR and save its extracted text.',
          }),
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          routingSource: 'local_intent_engine',
        };
        setMessages((prev) => [...prev, offlineDocTurn]);
        setIsLoading(false);
        return;
      }

      try {
        const form = new FormData();
        form.append('file', attached.file, attached.filename);
        form.append('filename', attached.filename);
        form.append('mimeType', attached.mimeType);
        form.append('sourceChannel', attached.sourceChannel);
        form.append('userPrompt', effectiveText);
        form.append('language', lang);
        form.append('businessId', businessId);
        form.append('createdBy', profile.ownerName || 'Owner');
        if (attached.extractedText) {
          form.append('extractedText', attached.extractedText);
        }

        const res = await apiFetch('/api/ai-munshi/analyze-document', {
          method: 'POST',
          businessId,
          body: form,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.review) {
          throw new Error(data.error || 'Document analysis failed.');
        }

        const review = data.review as DocumentReviewPayload;
        setActiveAttachedDocument(review);

        const docTurn: AIMunshiMessage = {
          id: 'm_doc_' + (Date.now() + 1),
          sender: 'munshi',
          text: review.summaryText,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          routingSource:
            review.extractionMode === 'deterministic_fallback' ? 'local_intent_engine' : 'ai_model',
          documentReview: {
            ...review,
            status: 'pending',
          },
        };
        setMessages((prev) => [...prev, docTurn]);
        speakText(review.summaryText, profile.preferredLanguage);
      } catch (err: any) {
        const errTurn: AIMunshiMessage = {
          id: 'm_doc_err_' + Date.now(),
          sender: 'munshi',
          text: err?.message || 'Unable to analyze attached document.',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          routingSource: 'local_intent_engine',
        };
        setMessages((prev) => [...prev, errTurn]);
      } finally {
        setIsLoading(false);
      }
      return;
    }

    // WAKE-WORD STYLE ARCHITECTURE: "Munshi" / "منشی" / "Hello Munshi"
    const lowerClean = text.toLowerCase().replace(/[!.,?،؟]/g, '').trim();
    if (
      lowerClean === 'munshi' ||
      lowerClean === 'ai munshi' ||
      lowerClean === 'منشی' ||
      lowerClean === 'منشی جی' ||
      lowerClean === 'hello munshi' ||
      lowerClean === 'hey munshi' ||
      lowerClean === 'suno munshi'
    ) {
      const wakeReply =
        profile.preferredLanguage === 'ur'
          ? 'جی صاحب، میں حاضر ہوں۔ حکم کریں کیا کام ہے؟'
          : profile.preferredLanguage === 'sd'
          ? 'هاڻي صاحب، مان حاضر آهيان۔ حڪم ڪريو ڇا ڪرڻو آهي؟'
          : profile.preferredLanguage === 'ps'
          ? 'هو صاحب، زه چمتو یم. حکم وکړئ څه مرسته کولی شم؟'
          : profile.preferredLanguage === 'pa'
          ? 'جی جناب، میں حاضر آں۔ دسو کی خدمت کراں؟'
          : 'Yes sir, I am here. How can I help with your business today?';

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: wakeReply,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
        tokensUsed: 0,
      };
      setMessages((prev) => [...prev, munshiTurn]);
      speakText(wakeReply, profile.preferredLanguage);
      setIsLoading(false);
      return;
    }

    // STEP 1: If user is asking a question about the currently attached document, route straight to AI Munshi with document context
    const asksAboutAttachedDoc =
      Boolean(activeAttachedDocument) &&
      /(bill|invoice|parchi|document|attachment|item|price|rate|total|supplier|customer|tax|discount|date|stock|ledger|اس بل|اس پرچی|دستاویز|بل میں|پروڈکٹ|ریٹ|ٹوٹل|د دې بل|هن بل|دستاويز)/i.test(
        text
      );

    // Run Smart Local Intent & Rule Engine first (0 AI Cost) unless explicitly discussing attached document
    const localResult: ReturnType<typeof routeUserRequest> = asksAboutAttachedDoc
      ? {
          requiresAI: true,
          minimalContext: prepareContextData(),
          reply: '',
          routingSource: 'local_intent_engine',
          intentCategory: undefined,
          actionProposal: undefined,
          speechSynthesisText: undefined,
        }
      : routeUserRequest(text, {
          customers,
          suppliers,
          products,
          invoices,
          expenses,
          purchases,
          khataTransactions,
          profile,
          language: profile.preferredLanguage,
          currentView: activeView,
        });

    // Handle Voice Cancellation Intent ("nahi", "no", "cancel", "mat karo")
    if (localResult.intentCategory === 'VOICE_CANCELLATION') {
      clarificationAttemptsRef.current = 0;
      const pendingMsg = [...messages].reverse().find(
        (m) => m.actionProposal && m.actionProposal.status === 'pending'
      );
      if (pendingMsg && pendingMsg.actionProposal) {
        handleCancelAction(pendingMsg.id);
      }

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: localResult.reply,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
        tokensUsed: 0,
      };
      setMessages((prev) => [...prev, munshiTurn]);
      speakText(localResult.reply, profile.preferredLanguage);
      setIsLoading(false);
      return;
    }

    // Handle Voice Confirmation Intent ("haan", "yes", "theek hai", "confirm")
    if (localResult.intentCategory === 'VOICE_CONFIRMATION') {
      clarificationAttemptsRef.current = 0;
      const pendingMsg = [...messages].reverse().find(
        (m) => m.actionProposal && m.actionProposal.status === 'pending'
      );
      if (pendingMsg && pendingMsg.actionProposal) {
        handleConfirmAction(
          pendingMsg.actionProposal,
          pendingMsg.id
        );
        const confirmReply = profile.preferredLanguage === 'ur'
          ? 'جی ہاں، کارروائی کی تصدیق اور ریکارڈنگ مکمل ہو گئی ہے۔'
          : profile.preferredLanguage === 'sd'
          ? 'هاڻي ڪارروائي جي تصديق ٿي وئي آهي۔'
          : profile.preferredLanguage === 'ps'
          ? 'کړنه تایید او ثبت شوه.'
          : profile.preferredLanguage === 'pa'
          ? 'کارروائی منظور تے محفوظ ہو گئی اے۔'
          : 'Action confirmed and processed.';

        const munshiTurn: AIMunshiMessage = {
          id: 'm_' + (Date.now() + 1),
          sender: 'munshi',
          text: confirmReply,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          routingSource: 'local_intent_engine',
          tokensUsed: 0,
        };
        setMessages((prev) => [...prev, munshiTurn]);
        speakText(confirmReply, profile.preferredLanguage);
        setIsLoading(false);
        return;
      }
    }

    if (!localResult.requiresAI) {
      // Local command successfully understood -> reset clarification attempts counter
      clarificationAttemptsRef.current = 0;

      let actionProp = localResult.actionProposal;

      // Automatically execute immediate navigation & tool actions without prompt friction
      if (actionProp && actionProp.requiresConfirmation === false) {
        if (actionProp.type === 'NAVIGATE' && actionProp.details?.view) {
          setActiveView(actionProp.details.view);
        } else if (actionProp.type === 'OPEN_CAMERA') {
          setActiveView('billing');
          window.dispatchEvent(new CustomEvent('open-pos-camera'));
        } else if (actionProp.type === 'NEW_BILL') {
          setActiveView('billing');
          window.dispatchEvent(new CustomEvent('new-pos-bill'));
        } else if (actionProp.type === 'OPEN_KHATA') {
          setActiveView('khata');
        } else if (actionProp.type === 'SHOW_LAST_BILL') {
          setActiveView('billing');
        } else if (actionProp.type === 'CLOSE_MUNSHI') {
          setIsAIMunshiOpen(false);
        }
      }

      // Trusted Actions Check: auto-approve low-risk actions if authorized by user
      if (
        actionProp &&
        actionProp.type === 'ADD_EXPENSE' &&
        profile.trustedAIActions?.allowAutoDailyExpense
      ) {
        addExpense({
          category: actionProp.details.category || 'Rozmara Kharcha',
          amount: Number(actionProp.details.amount) || 100,
          date: new Date().toISOString(),
          notes: actionProp.details.notes || 'Recorded via AI Munshi (Auto-Approved)',
          paidVia: 'Cash',
        });
        actionProp = { ...actionProp, status: 'confirmed' };
      }

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: localResult.reply,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: localResult.routingSource,
        tokensUsed: 0,
        actionProposal: actionProp,
      };

      setMessages((prev) => [...prev, munshiTurn]);

      if (localResult.speechSynthesisText) {
        speakText(localResult.speechSynthesisText, profile.preferredLanguage);
      }
      setIsLoading(false);
      return;
    }

    // STEP 2: Clarification Flow (skip if an attached document Q&A is active)
    if (!asksAboutAttachedDoc && clarificationAttemptsRef.current === 0) {
      clarificationAttemptsRef.current = 1;
      let clarificationReply = '';
      if (profile.preferredLanguage === 'ur') {
        clarificationReply = '';
      } else if (profile.preferredLanguage === 'sd') {
        clarificationReply = 'اوھان جي ڳالھ سمجھ ۾ نه آئي، مھرباني ڪري وري چئو۔';
      } else if (profile.preferredLanguage === 'ps') {
        clarificationReply = 'ستاسو خبره ونه پوهېدم، مهرباني وکړئ بیا ووایاست.';
      } else if (profile.preferredLanguage === 'pa') {
        clarificationReply = 'تہاڈی گل سمجھ نہیں آئی، مہربانی کر کے دوبارہ بولو۔';
      } else if (profile.preferredLanguage === 'en') {
        clarificationReply = 'I could not understand that. Please say it again clearly.';
      } else {
        clarificationReply = 'Aap ki baat samajh nahi aayi, meherbani karke dobara bolen.';
      }

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: clarificationReply,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
        tokensUsed: 0,
      };

      setMessages((prev) => [...prev, munshiTurn]);
      speakText(clarificationReply, profile.preferredLanguage);
      setIsLoading(false);
      return;
    } else if (!asksAboutAttachedDoc && clarificationAttemptsRef.current === 1) {
      clarificationAttemptsRef.current = 2;
      let clarificationReply = '';
      if (profile.preferredLanguage === 'ur') {
        clarificationReply = '';
      } else if (profile.preferredLanguage === 'sd') {
        clarificationReply = 'مون کي اڃا به ڳالھ سمجھ ۾ نه آئي، ٿورو صاف چئو۔';
      } else if (profile.preferredLanguage === 'ps') {
        clarificationReply = 'زه لا هم په خبره ونه پوهېدم، لږ واضح ووایاست.';
      } else if (profile.preferredLanguage === 'pa') {
        clarificationReply = 'مینوں ہجے وی سمجھ نہیں آئی، تھوڑا واضح بولو۔';
      } else if (profile.preferredLanguage === 'en') {
        clarificationReply = 'I still could not catch that. Please speak a little more clearly.';
      } else {
        clarificationReply = 'Mujhe abhi bhi baat samajh nahi aayi, thora wazeh bolen.';
      }

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: clarificationReply,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
        tokensUsed: 0,
      };

      setMessages((prev) => [...prev, munshiTurn]);
      speakText(clarificationReply, profile.preferredLanguage);
      setIsLoading(false);
      return;
    }

    // 3rd attempt: Escalate to Workers AI API with minimal context
    clarificationAttemptsRef.current = 0;

    if (!isOnline) {
      const offlineTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: pickLang(profile.preferredLanguage, {
          ur: 'جناب، انٹرنیٹ کنکشن دستیاب نہیں ہے۔ آپ کے تمام دکانی ٹولز اور کھاتہ آف لائن موڈ میں دستیاب ہیں۔',
          sd: 'جناب، انٽرنيٽ ڪنيڪشن موجود ناهي. توهان جا سڀ دڪاني اوزار ۽ کاتو آف لائن موڊ ۾ ڪم ڪري رهيا آهن.',
          pa: 'جناب، انٹرنیٹ کنکشن دستیاب نہیں۔ تہاڈے سارے دکانی ٹولز تے کھاتہ آف لائن موڈ وچ کم کر رہے نیں.',
          ps: 'محترمه، انټرنیټ نشته. ستاسو ټول دوکاني وسایل او کهاته په آفلاین ډول کار کوي.',
          en: 'You are currently offline. Your local ledger, inventory, and shop tools are working normally.',
        }),
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
        tokensUsed: 0,
      };
      setMessages((prev) => [...prev, offlineTurn]);
      setIsLoading(false);
      return;
    }

    try {
      const response = await apiFetch('/api/ai-munshi/chat', {
        method: 'POST',
        businessId,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          language: profile.preferredLanguage,
          businessProfile: profile,
          contextData: localResult.minimalContext || prepareContextData(),
          attachedDocumentContext: activeAttachedDocument || null,
          conversationHistory: [
            ...aiMunshiSessionStore.getRecentTurns(businessId, 5),
            ...(aiMunshiSessionStore.getRelevantMemory(businessId, text)
              ? [{ role: 'assistant', content: `Relevant earlier context: ${aiMunshiSessionStore.getRelevantMemory(businessId, text)}` }]
              : []),
            { role: 'user', content: text },
          ].slice(-7),
        }),
      });

      const data = await response.json();
      const munshiReplyText = data.reply || 'Janab, aap ka hukum samajh liya hai.';

      const munshiTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: munshiReplyText,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: data.routingSource || 'ai_model',
        tokensUsed: data.tokensUsed || 0,
        executionSpeedMs: data.executionSpeedMs,
        actionProposal: data.actionProposal
          ? {
              ...data.actionProposal,
              status: 'pending',
            }
          : undefined,
      };

      setMessages((prev) => [...prev, munshiTurn]);

      if (data.speechSynthesisText) {
        speakText(data.speechSynthesisText, profile.preferredLanguage);
      }
    } catch (err: any) {
      console.warn('AI Munshi API error:', err);
      const fallbackTurn: AIMunshiMessage = {
        id: 'm_' + (Date.now() + 1),
        sender: 'munshi',
        text: 'Janab, local books mehfooz hain. Aaj ki sale aur khata records bilkul update hain.',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        routingSource: 'local_intent_engine',
      };
      setMessages((prev) => [...prev, fallbackTurn]);
    } finally {
      setIsLoading(false);
    }
  };

  // Safe Action Proposal Confirmation Handler
  const handleConfirmAction = async (proposal: NonNullable<AIMunshiMessage['actionProposal']>, messageId: string) => {
    if (executingActionIdsRef.current.has(messageId)) return;
    executingActionIdsRef.current.add(messageId);
    setExecutingActionIds((prev) => [...prev, messageId]);
    try {
      const { type, details } = proposal;
      let serverActionMessage: string | null = null;
      const serverBackedActions = ['ADD_UDHAAR', 'RECORD_PAYMENT', 'ADD_EXPENSE', 'ADJUST_STOCK', 'RECORD_SUPPLIER_PAYMENT', 'TRANSFER_CASH_BANK', 'RECORD_STAFF_ADVANCE'];
      if (serverBackedActions.includes(type)) {
        const actionDetails: Record<string, any> = { ...details };
        if (type === 'ADJUST_STOCK') actionDetails.quantityDelta = Number(details.quantityDelta ?? details.quantity);
        if (type === 'RECORD_STAFF_ADVANCE') actionDetails.paymentMethod = details.paymentMethod || 'cash';
        if (type === 'RECORD_SUPPLIER_PAYMENT') {
          const supplier = (suppliers || []).find((item) => item.id === details.supplierId || item.name.toLowerCase().includes(String(details.supplierName || '').toLowerCase()));
          if (supplier) { actionDetails.supplierId = supplier.id; actionDetails.supplierName = supplier.name; }
          actionDetails.paymentMethod = details.paymentMethod || 'cash';
        }
        if (type === 'TRANSFER_CASH_BANK') { actionDetails.fromAccountType = details.fromAccountType || 'cash'; actionDetails.toAccountType = details.toAccountType || 'bank'; }
        const response = await apiFetch('/api/ai-munshi/execute-action', {
          method: 'POST', businessId, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: { type, details: actionDetails }, userApproved: true, createdBy: profile.ownerName || 'Owner', idempotencyKey: messageId }),
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Action was not completed');
        serverActionMessage = data.message || 'درخواست کامیابی سے مکمل ہو گئی۔';
        if (loadInitialData) { try { await loadInitialData(); } catch { /* Action succeeded; refresh can be retried separately without repeating the transaction. */ } }
      } else if (type === 'CREATE_INVOICE') {
        setActiveView('billing');
        setIsAIMunshiOpen(false);
      } else if (type === 'OPEN_KHATA') {
        setActiveView('khata');
        setIsAIMunshiOpen(false);
      } else if (type === 'WHATSAPP_SUMMARY') {
        const textMsg = details?.messageText || '';
        const response = await apiFetch('/api/ai-munshi/execute-action', { method: 'POST', businessId,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: { type, details }, userApproved: true, createdBy: profile.ownerName || 'Owner', idempotencyKey: messageId }) });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'WhatsApp share approval failed');
        if (navigator.clipboard) navigator.clipboard.writeText(textMsg).catch(() => {});
        openManualWhatsApp(textMsg, details?.phone);
        serverActionMessage = 'واٹس ایپ شیئر کمپوزر کھول دیا گیا ہے۔ بھیجنے کے لیے وہاں Send دبائیں۔';
      } else if (type === 'ADD_UDHAAR') {
        const targetCustomer = (customers || []).find(
          (c) => c.name.toLowerCase().includes((details.customerName || '').toLowerCase())
        ) || customers?.[0];

        if (targetCustomer && details.amount) {
          recordKhataTransaction(
            'customer',
            targetCustomer.id,
            targetCustomer.name,
            'credit_given',
            Number(details.amount),
            details.notes || 'AI Munshi voice record'
          );
        }
      } else if (type === 'RECORD_PAYMENT') {
        const targetCustomer = (customers || []).find(
          (c) => c.name.toLowerCase().includes((details.customerName || '').toLowerCase())
        ) || customers?.[0];

        if (targetCustomer && details.amount) {
          recordKhataTransaction(
            'customer',
            targetCustomer.id,
            targetCustomer.name,
            'payment_received',
            Number(details.amount),
            details.notes || 'Payment wasooli'
          );
        }
      } else if (type === 'ADD_EXPENSE') {
        addExpense({
          category: details.category || 'Rozmara Kharcha',
          amount: Number(details.amount) || 100,
          date: new Date().toISOString(),
          notes: details.notes || 'Recorded via AI Munshi',
          paidVia: 'Cash',
        });
      } else if (type === 'ADJUST_STOCK') {
        const matchProduct = products.find((p) =>
          p.name.toLowerCase().includes((details.productName || '').toLowerCase())
        );
        if (matchProduct && details.quantity) {
          adjustStock(matchProduct.id, Number(details.quantity), details.notes || 'AI Munshi adjustment');
        }
      } else if (type === 'QUICK_SALE') {
        const items = details.items && details.items.length > 0
          ? details.items
          : [
              {
                productId: details.productId || 'prod_custom',
                productName: details.productName || 'Sale Item',
                quantity: Number(details.quantity) || 1,
                unitPrice: Number(details.unitPrice) || Number(details.total) || 100,
                unit: details.unit || 'عدد',
                total: Number(details.total) || (Number(details.quantity) || 1) * (Number(details.unitPrice) || 100),
              }
            ];

        setPendingPOSSale({
          customerId: details.customerId,
          customerName: details.customerName || 'Walk-in Customer',
          customerPhone: details.customerPhone,
          items,
          notes: details.notes || 'AI Munshi fast counter sale',
        });
        setActiveView('billing');
        setIsAIMunshiOpen(false);
      } else if (type === 'RECORD_SUPPLIER_PAYMENT') {
        const sId = details.supplierId;
        const s = (suppliers || []).find((sup) => sup.id === sId) || suppliers?.[0];
        if (s && details.amount) {
          recordKhataTransaction(
            'supplier',
            s.id,
            s.name,
            'payment_made',
            Number(details.amount),
            details.notes || 'Supplier payment via AI Munshi'
          );
          apiFetch('/api/financial/supplier-payment', {
            method: 'POST',
            businessId,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              supplierId: s.id,
              supplierName: s.name,
              amount: Number(details.amount),
              paymentMethod: 'cash',
              notes: details.notes || 'AI Munshi supplier payment',
            }),
          }).catch(() => {});
        }
      } else if (type === 'TRANSFER_CASH_BANK') {
        if (details.amount) {
          apiFetch('/api/financial/transaction', {
            method: 'POST',
            businessId,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              accountType: 'bank',
              type: 'transfer_in',
              amount: Number(details.amount),
              category: 'transfer',
              description: details.notes || 'Cash to bank transfer via AI Munshi',
            }),
          }).catch(() => {});
        }
      } else if (type === 'RECORD_STAFF_ADVANCE') {
        if (details.staffId && details.amount) {
          apiFetch('/api/staff/transaction', {
            method: 'POST',
            businessId,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              staffId: details.staffId,
              type: 'advance',
              amount: Number(details.amount),
              paymentMethod: 'cash',
              notes: details.notes || 'Staff advance via AI Munshi',
            }),
          }).catch(() => {});
        }
      } else if (type === 'REPEAT_LAST_SALE') {
        if (details.items && details.items.length > 0) {
          setPendingPOSSale({
            customerId: details.customerId,
            customerName: details.customerName || 'Walk-in Customer',
            customerPhone: details.customerPhone,
            items: details.items,
            notes: 'Repeat of previous invoice via AI Munshi',
          });
          setActiveView('billing');
          setIsAIMunshiOpen(false);
        }
      } else if (type === 'NAVIGATE') {
        if (details.view) {
          setActiveView(details.view);
          setIsAIMunshiOpen(false);
        }
      } else if (type === 'OPEN_CAMERA') {
        setActiveView('billing');
        setIsAIMunshiOpen(false);
        window.dispatchEvent(new CustomEvent('open-pos-camera'));
      } else if (type === 'NEW_BILL') {
        setActiveView('billing');
        setIsAIMunshiOpen(false);
        window.dispatchEvent(new CustomEvent('new-pos-bill'));
      } else if (type === 'SHOW_LAST_BILL') {
        setActiveView('billing');
        setIsAIMunshiOpen(false);
      } else if (type === 'CLOSE_MUNSHI') {
        setIsAIMunshiOpen(false);
      }

      // Update message state to confirmed
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.actionProposal
            ? { ...m, actionProposal: { ...m.actionProposal, status: 'confirmed' } }
            : m
        )
      );
      if (serverActionMessage) {
        setMessages((prev) => [...prev, { id: 'action_ok_' + Date.now(), sender: 'munshi', text: serverActionMessage!,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), routingSource: 'local_intent_engine', tokensUsed: 0 }]);
      }
    } catch (err) {
      console.error('Action execution failed:', err);
      const failMsg =
        profile.preferredLanguage === 'ur'
          ? 'معذرت، ریکارڈ محفوظ نہیں ہو سکا۔ برائے مہربانی دوبارہ کوشش کریں۔'
          : profile.preferredLanguage === 'sd'
          ? 'معاف ڪجو، رڪارڊ محفوظ نه ٿي سگهيو۔ مهرباني ڪري ٻيهر ڪوشش ڪريو۔'
          : profile.preferredLanguage === 'ps'
          ? 'بښنه غواړم، معلومات ثبت نه شول. مهرباني وکړئ بیا هڅه وکړئ.'
          : profile.preferredLanguage === 'pa'
          ? 'معافی، ریکارڈ محفوظ نہیں ہو سکیا۔ فیر کوشش کرو جی۔'
          : 'Sorry, the record could not be saved. Please try again.';

      setMessages((prev) => [
        ...prev,
        {
          id: 'm_err_' + Date.now(),
          sender: 'munshi',
          text: failMsg,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          routingSource: 'local_intent_engine',
        },
      ]);
      speakText(failMsg, profile.preferredLanguage);
    } finally {
      executingActionIdsRef.current.delete(messageId);
      setExecutingActionIds((prev) => prev.filter((id) => id !== messageId));
    }
  };

  const handleCancelAction = (messageId: string) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId && m.actionProposal
          ? { ...m, actionProposal: { ...m.actionProposal, status: 'cancelled' } }
          : m
      )
    );
  };

  if (!isAIMunshiOpen) return null;

  return (
    <div
      id="ai-munshi-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-xs"
    >
      <div className="bg-white w-full max-w-md h-full flex flex-col shadow-2xl border-l border-slate-200 animate-in slide-in-from-right duration-200">
        {/* Header */}
        <div className="bg-[#0a2e2a] text-white p-4 flex items-center justify-between shrink-0 shadow-md">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#00f2ad1a] border border-[#00f2ad33] flex items-center justify-center text-[#00f2ad] relative shrink-0">
              <Sparkles className="w-5 h-5" />
              {isListening && (
                <span className="absolute -top-1 -right-1 flex h-3 w-3">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#00f2ad] opacity-75" />
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-[#00f2ad]" />
                </span>
              )}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-bold text-sm sm:text-base text-white leading-tight">
                  {t('navAIMunshi', profile.preferredLanguage)}
                </h3>
                <span className="text-[10px] bg-[#00f2ad26] border border-[#00f2ad40] px-2 py-0.5 rounded-full text-[#00f2ad] font-bold uppercase tracking-wider">
                  {t('activeStatus', profile.preferredLanguage)}
                </span>
              </div>
              <p className="text-xs text-[#00f2ad]/80 truncate mt-0.5">
                {t('munshiSubtitle', profile.preferredLanguage)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              id="business-xray-btn"
              onClick={runBusinessXray}
              disabled={!isOnline || isXrayLoading}
              className="px-2.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white cursor-pointer"
              title="Business X-Ray — read-only business health check"
            >
              <Zap className="w-3.5 h-3.5" />
              <span className="text-[11px] hidden sm:inline">{isXrayLoading ? 'Checking…' : aiMunshiUnreadAlertCount > 0 ? `X-Ray (${aiMunshiUnreadAlertCount})` : 'X-Ray'}</span>
            </button>
            {voiceSupported && (
              <button
                id="toggle-hands-free-btn"
                onClick={toggleHandsFree}
                className={`px-2.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                  isHandsFree
                    ? 'bg-[#00f2ad] text-[#0a2e2a] shadow-xs'
                    : 'bg-white/10 hover:bg-white/20 text-white'
                }`}
                title="Hands-Free Continuous Voice Mode"
              >
                <Mic className="w-3.5 h-3.5" />
                <span className="text-[11px] hidden sm:inline">
                  {isHandsFree ? t('handsFreeBtnText', profile.preferredLanguage) : t('voiceSubtitle', profile.preferredLanguage)}
                </span>
              </button>
            )}

            <button
              onClick={() => setIsAIMunshiOpen(false)}
              className="w-8 h-8 rounded-full border border-white/20 flex items-center justify-center text-white/80 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Listening Banner if voice is active */}
        {isListening && (
          <div className="bg-[#0d3b36] border-b border-[#00f2ad33] text-white px-4 py-2.5 text-xs flex items-center justify-between animate-pulse">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#00f2ad] animate-ping" />
              <span className="font-bold text-[#00f2ad]">
                {t('voiceListening', profile.preferredLanguage)}
              </span>
            </div>
            {transcript && <span className="italic text-white/90 truncate max-w-[200px]">"{transcript}"</span>}
          </div>
        )}

        {/* Speaking Banner if assistant is talking through speaker */}
        {isSpeaking && (
          <div className="bg-[#00f2ad]/15 border-b border-[#00f2ad40] text-[#0a2e2a] px-4 py-2 text-xs flex items-center justify-between animate-pulse">
            <div className="flex items-center gap-2">
              <Volume2 className="w-4 h-4 text-[#0a5e54]" />
              <span className="font-bold text-[#0a5e54]">
                {profile.preferredLanguage === 'ur'
                  ? 'اے آئی منشی جواب دے رہا ہے...'
                  : profile.preferredLanguage === 'sd'
                  ? 'منشي جواب ڏئي رهيو آهي...'
                  : profile.preferredLanguage === 'ps'
                  ? 'منشي ځواب ورکوي...'
                  : profile.preferredLanguage === 'pa'
                  ? 'منشی جواب دے رہیا اے...'
                  : 'AI Munshi is replying...'}
              </span>
            </div>
            <span className="text-[10px] text-slate-600 bg-white/70 px-2 py-0.5 rounded-md font-semibold">
              {pickLang(profile.preferredLanguage, {
                ur: 'فون اسپیکر',
                sd: 'فون اسپيڪر',
                pa: 'فون سپیکر',
                ps: 'د تلیفون سپیکر',
                en: 'Phone Speaker',
              })}
            </span>
          </div>
        )}

        {/* Quick Suggestion Chips */}
        <div className="p-3 bg-[#f4f7f6] border-b border-[#e5e7eb] overflow-x-auto whitespace-nowrap flex gap-2 shrink-0">
          <button
            onClick={() => handleSendMessage(t('chipTodaySales', profile.preferredLanguage))}
            className="px-3 py-1.5 rounded-full bg-white border border-[#e5e7eb] text-[#1a1c1e] text-[11px] font-semibold hover:border-[#00f2ad] hover:text-[#0a5e54] shadow-2xs shrink-0 transition-colors cursor-pointer"
          >
            {t('chipTodaySales', profile.preferredLanguage)}
          </button>
          <button
            onClick={() => handleSendMessage(t('chipLowStock', profile.preferredLanguage))}
            className="px-3 py-1.5 rounded-full bg-white border border-[#e5e7eb] text-[#1a1c1e] text-[11px] font-semibold hover:border-[#00f2ad] hover:text-[#0a5e54] shadow-2xs shrink-0 transition-colors cursor-pointer"
          >
            {t('chipLowStock', profile.preferredLanguage)}
          </button>
          <button
            onClick={() => handleSendMessage(t('chipCustomerDebt', profile.preferredLanguage))}
            className="px-3 py-1.5 rounded-full bg-white border border-[#e5e7eb] text-[#1a1c1e] text-[11px] font-semibold hover:border-[#00f2ad] hover:text-[#0a5e54] shadow-2xs shrink-0 transition-colors cursor-pointer"
          >
            {t('chipCustomerDebt', profile.preferredLanguage)}
          </button>
          <button
            onClick={() => handleSendMessage(t('chipNewBill', profile.preferredLanguage))}
            className="px-3 py-1.5 rounded-full bg-white border border-[#e5e7eb] text-[#1a1c1e] text-[11px] font-semibold hover:border-[#00f2ad] hover:text-[#0a5e54] shadow-2xs shrink-0 transition-colors cursor-pointer"
          >
            {t('chipNewBill', profile.preferredLanguage)}
          </button>
        </div>

        {/* Chat Messages Body */}
        <div className="flex-1 p-4 overflow-y-auto space-y-3.5 bg-[#f4f7f6]">
          {messages.map((m) => {
            const isMunshi = m.sender === 'munshi';
            return (
              <div
                key={m.id}
                className={`flex flex-col ${isMunshi ? 'items-start' : 'items-end'}`}
              >
                <div
                  className={`max-w-[88%] rounded-2xl p-3.5 text-xs leading-relaxed shadow-xs ${
                    isMunshi
                      ? 'bg-white border border-[#f0f0f0] text-[#1a1c1e] rounded-tl-xs'
                      : 'bg-[#0a2e2a] text-white rounded-tr-xs'
                  }`}
                >
                  {isMunshi && (
                    <div className="mb-1.5 flex items-center gap-1.5">
                      {m.routingSource === 'local_intent_engine' && (
                        <span className="inline-flex items-center gap-1 text-[9px] bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded-full font-bold border border-emerald-200">
                          <Zap className="w-2.5 h-2.5 text-emerald-600" />
                          <span>لوکل رولز (0 ٹوکن لاگت)</span>
                        </span>
                      )}
                      {m.routingSource === 'cached_summary' && (
                        <span className="inline-flex items-center gap-1 text-[9px] bg-blue-50 text-blue-700 px-1.5 py-0.5 rounded-full font-bold border border-blue-200">
                          <Zap className="w-2.5 h-2.5 text-blue-600" />
                          <span>کیش سمری (فوری)</span>
                        </span>
                      )}
                      {(m.routingSource === 'ai_model' || m.routingSource === 'ai_model_primary' || m.routingSource === 'ai_model_fallback') && (
                        <span className="inline-flex items-center gap-1 text-[9px] bg-purple-50 text-purple-700 px-1.5 py-0.5 rounded-full font-bold border border-purple-200">
                          <Sparkles className="w-2.5 h-2.5 text-purple-600" />
                          <span>AI ماڈل {m.tokensUsed ? `(~${m.tokensUsed} ٹوکن)` : ''}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {m.attachment && (
                    <div className="mb-2 rounded-xl overflow-hidden border border-white/15 bg-black/15 p-2 flex items-center gap-2">
                      {m.attachment.previewDataUrl ? (
                        <img
                          src={m.attachment.previewDataUrl}
                          alt={m.attachment.filename}
                          className="w-12 h-12 rounded-lg object-cover shrink-0 border border-white/20"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
                          <FileText className="w-5 h-5 text-[#00f2ad]" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1 text-[11px]">
                        <div className="font-bold truncate">{m.attachment.filename}</div>
                        <div className="opacity-75 text-[10px]">
                          {(m.attachment.sizeBytes / 1024).toFixed(1)} KB
                        </div>
                      </div>
                    </div>
                  )}

                  <p className="whitespace-pre-line">{m.text}</p>

                  {/* Editable Document Review & Explicit Commit Card */}
                  {m.documentReview && (
                    <div className="mt-3 p-3 rounded-xl border border-emerald-200 bg-slate-50 text-slate-900 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2">
                        <div className="flex items-center gap-1.5 font-bold text-xs text-[#0a5e54]">
                          <Receipt className="w-4 h-4 shrink-0" />
                          <span>{t('docReviewTitle', lang)}</span>
                        </div>
                        {m.documentReview.r2Key && !m.documentReview.r2Key.startsWith('no-r2/') ? (
                          <button
                            type="button"
                            onClick={() => handleOpenOriginalDocPreview(m.documentReview!.r2Key, m.documentReview!.originalFilename, m.documentReview!.mimeType)}
                            className="px-2 py-1 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-[10px] font-bold text-slate-700 flex items-center gap-1 cursor-pointer shrink-0"
                          >
                            <Eye className="w-3 h-3" />
                            <span>Original</span>
                          </button>
                        ) : m.documentReview.rawText ? (
                          <button
                            type="button"
                            onClick={() => handlePrintSavedDocument(m.documentReview!.rawText || '', m.documentReview!.originalFilename)}
                            className="px-2 py-1 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-[10px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                          >
                            <Receipt className="w-3 h-3" />
                            <span>PDF / Print</span>
                          </button>
                        ) : null}
                      </div>

                      {m.documentReview.duplicateWarning?.isDuplicate && (
                        <div className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-rose-900 text-[11px] space-y-1.5">
                          <div className="flex items-center gap-1.5 font-bold">
                            <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                            <span>{t('docDuplicateWarningTitle', lang)}</span>
                          </div>
                          <p className="text-[10px] leading-snug">{m.documentReview.duplicateWarning.reason}</p>
                          {m.documentReview.status === 'pending' && (
                            <label className="flex items-center gap-1.5 text-[10px] font-semibold cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(duplicateOverrides[m.id])}
                                onChange={(e) =>
                                  setDuplicateOverrides((prev) => ({
                                    ...prev,
                                    [m.id]: e.target.checked,
                                  }))
                                }
                                className="rounded border-rose-400"
                              />
                              <span>
                                {pickLang(lang, {
                                  ur: 'ڈپلیکیٹ کے باوجود محفوظ کرنے کی اجازت دیں (Override)',
                                  sd: 'ڊپليڪيٽ هوندي به محفوظ ڪرڻ جي اجازت ڏيو',
                                  pa: 'ڈپلیکیٹ ہوندیاں وی سیو کرن دی اجازت دیو',
                                  ps: 'سره له دوه ګوني والي د خوندي کولو اجازه ورکړئ',
                                  en: 'Allow duplicate entry anyway (explicit override)',
                                })}
                              </span>
                            </label>
                          )}
                        </div>
                      )}

                      {m.documentReview.hasMathDiscrepancy && (
                        <div className="p-2 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-[10px] flex items-center gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          <span>
                            Math check: Items total Rs. {m.documentReview.totalAmount.toLocaleString()} differs from reported Rs.{' '}
                            {Number(m.documentReview.aiReportedTotal || 0).toLocaleString()}.
                          </span>
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2 text-[11px]">
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Type</label>
                          <select
                            disabled={m.documentReview.status !== 'pending'}
                            value={m.documentReview.documentType}
                            onChange={(e) =>
                              updateDocumentReviewInMessage(m.id, (rev) => ({
                                ...rev,
                                documentType: e.target.value as any,
                                partyType:
                                  e.target.value === 'sale_receipt'
                                    ? 'customer'
                                    : e.target.value === 'purchase_bill'
                                    ? 'supplier'
                                    : rev.partyType,
                              }))
                            }
                            className="w-full px-2 py-1 rounded-lg border border-slate-300 bg-white text-[11px] font-semibold"
                          >
                            <option value="purchase_bill">Purchase Bill</option>
                            <option value="sale_receipt">Sale Receipt</option>
                            <option value="stock_list">Stock List</option>
                            <option value="ledger_document">Ledger / Khata</option>
                            <option value="expense_bill">Expense Bill</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Invoice #</label>
                          <input
                            type="text"
                            disabled={m.documentReview.status !== 'pending'}
                            value={m.documentReview.invoiceNumber}
                            onChange={(e) =>
                              updateDocumentReviewInMessage(m.id, (rev) => ({
                                ...rev,
                                invoiceNumber: e.target.value,
                              }))
                            }
                            className="w-full px-2 py-1 rounded-lg border border-slate-300 bg-white text-[11px] font-mono"
                          />
                        </div>

                        <div className="col-span-2">
                          <div className="flex items-center justify-between mb-0.5">
                            <label className="text-[10px] font-semibold text-slate-500">Party / Vendor</label>
                            {m.documentReview.matchedPartyName && (
                              <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold">
                                Matched: {m.documentReview.matchedPartyName}
                                {m.documentReview.matchedPartyBalancePkr !== null &&
                                m.documentReview.matchedPartyBalancePkr !== undefined
                                  ? ` (Bal: Rs.${m.documentReview.matchedPartyBalancePkr})`
                                  : ''}
                              </span>
                            )}
                          </div>
                          <input
                            type="text"
                            disabled={m.documentReview.status !== 'pending'}
                            value={m.documentReview.partyName}
                            onChange={(e) =>
                              updateDocumentReviewInMessage(m.id, (rev) => ({
                                ...rev,
                                partyName: e.target.value,
                                matchedPartyId: null,
                              }))
                            }
                            className="w-full px-2 py-1 rounded-lg border border-slate-300 bg-white text-[11px] font-semibold"
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Date</label>
                          <input
                            type="date"
                            disabled={m.documentReview.status !== 'pending'}
                            value={m.documentReview.date}
                            onChange={(e) =>
                              updateDocumentReviewInMessage(m.id, (rev) => ({
                                ...rev,
                                date: e.target.value,
                              }))
                            }
                            className="w-full px-2 py-1 rounded-lg border border-slate-300 bg-white text-[11px]"
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">Payment</label>
                          <select
                            disabled={m.documentReview.status !== 'pending'}
                            value={m.documentReview.paymentMethod}
                            onChange={(e) =>
                              updateDocumentReviewInMessage(m.id, (rev) => ({
                                ...rev,
                                paymentMethod: e.target.value as any,
                                paidAmount: e.target.value === 'credit' ? 0 : rev.totalAmount,
                              }))
                            }
                            className="w-full px-2 py-1 rounded-lg border border-slate-300 bg-white text-[11px]"
                          >
                            <option value="cash">Cash</option>
                            <option value="credit">Credit / Udhaar</option>
                            <option value="bank">Bank</option>
                            <option value="easypaisa">EasyPaisa</option>
                            <option value="jazzcash">JazzCash</option>
                          </select>
                        </div>
                      </div>

                      {/* Line Items */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[10px] font-bold text-slate-600">
                          <span>Items ({m.documentReview.items.length})</span>
                          {m.documentReview.status === 'pending' && (
                            <button
                              type="button"
                              onClick={() =>
                                updateDocumentReviewInMessage(m.id, (rev) => ({
                                  ...rev,
                                  items: [
                                    ...rev.items,
                                    {
                                      id: `row_${Date.now()}`,
                                      name: '',
                                      quantity: 1,
                                      unit: 'unit',
                                      rate: 0,
                                      total: 0,
                                      matchConfidence: 'new',
                                      createNewProduct: true,
                                    },
                                  ],
                                }))
                              }
                              className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 hover:bg-emerald-200 flex items-center gap-0.5 cursor-pointer"
                            >
                              <Plus className="w-3 h-3" />
                              <span>Add</span>
                            </button>
                          )}
                        </div>

                        <div className="space-y-1.5 max-h-44 overflow-y-auto">
                          {m.documentReview.items.map((it, idx) => (
                            <div key={it.id} className="p-1.5 rounded-lg bg-white border border-slate-200 space-y-1">
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  disabled={m.documentReview!.status !== 'pending'}
                                  value={it.name}
                                  placeholder="Item name"
                                  onChange={(e) =>
                                    updateDocumentReviewInMessage(m.id, (rev) => ({
                                      ...rev,
                                      items: rev.items.map((row, rIdx) =>
                                        rIdx === idx
                                          ? { ...row, name: e.target.value, matchedProductId: null, matchConfidence: 'new' }
                                          : row
                                      ),
                                    }))
                                  }
                                  className="flex-1 min-w-0 px-1.5 py-0.5 rounded border border-slate-200 text-[11px] font-semibold"
                                />
                                <span
                                  className={`text-[9px] px-1.5 py-0.5 rounded font-bold shrink-0 ${
                                    it.matchConfidence === 'exact'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : it.matchConfidence === 'fuzzy'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {it.matchConfidence === 'exact'
                                    ? 'Matched'
                                    : it.matchConfidence === 'fuzzy'
                                    ? 'Similar'
                                    : 'New'}
                                </span>
                                {m.documentReview!.status === 'pending' && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateDocumentReviewInMessage(m.id, (rev) => ({
                                        ...rev,
                                        items: rev.items.filter((_, rIdx) => rIdx !== idx),
                                      }))
                                    }
                                    className="text-slate-400 hover:text-rose-600 p-0.5 cursor-pointer"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                              <div className="grid grid-cols-3 gap-1 text-[10px]">
                                <input
                                  type="number"
                                  step="0.01"
                                  disabled={m.documentReview!.status !== 'pending'}
                                  value={it.quantity}
                                  onChange={(e) => {
                                    const q = Math.max(0, Number(e.target.value) || 0);
                                    updateDocumentReviewInMessage(m.id, (rev) => ({
                                      ...rev,
                                      items: rev.items.map((row, rIdx) =>
                                        rIdx === idx
                                          ? { ...row, quantity: q, total: Math.round(q * row.rate * 100) / 100 }
                                          : row
                                      ),
                                    }));
                                  }}
                                  className="px-1.5 py-0.5 rounded border border-slate-200 font-mono"
                                  placeholder="Qty"
                                />
                                <input
                                  type="number"
                                  step="0.01"
                                  disabled={m.documentReview!.status !== 'pending'}
                                  value={it.rate}
                                  onChange={(e) => {
                                    const r = Math.max(0, Number(e.target.value) || 0);
                                    updateDocumentReviewInMessage(m.id, (rev) => ({
                                      ...rev,
                                      items: rev.items.map((row, rIdx) =>
                                        rIdx === idx
                                          ? { ...row, rate: r, total: Math.round(row.quantity * r * 100) / 100 }
                                          : row
                                      ),
                                    }));
                                  }}
                                  className="px-1.5 py-0.5 rounded border border-slate-200 font-mono"
                                  placeholder="Rate"
                                />
                                <div className="px-1.5 py-0.5 rounded bg-slate-50 font-mono font-bold text-right">
                                  Rs. {(Math.round(it.quantity * it.rate * 100) / 100).toLocaleString()}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1 border-t border-slate-200 text-xs font-bold">
                        <span>Total:</span>
                        <span className="font-mono text-[#0a5e54]">
                          Rs. {m.documentReview.totalAmount.toLocaleString()}
                        </span>
                      </div>

                      {m.documentReview.status === 'pending' ? (
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={savingDocMsgId === m.id}
                            onClick={() => handleCommitReviewedDocument(m.id)}
                            className="flex-1 py-1.5 px-2.5 bg-[#0a2e2a] hover:bg-[#0d3b36] disabled:opacity-50 text-[#00f2ad] rounded-lg font-bold text-[11px] flex items-center justify-center gap-1 cursor-pointer"
                          >
                            {savingDocMsgId === m.id ? (
                              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            <span>{t('docConfirmSaveBtn', lang)}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDiscardReviewedDocument(m.id)}
                            className="py-1.5 px-2.5 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-lg text-[11px] font-medium cursor-pointer"
                          >
                            {t('docDiscardBtn', lang)}
                          </button>
                        </div>
                      ) : m.documentReview.status === 'saved' ? (
                        <div className="p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-bold flex items-center gap-1.5">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>{m.documentReview.savedSummary || t('entrySavedToBooks', lang)}</span>
                        </div>
                      ) : (
                        <div className="text-slate-500 italic text-[11px]">
                          {t('entryCancelled', lang)}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Financial Safety: Action Proposal Card */}
                  {m.actionProposal && (
                    <div className={`mt-2.5 p-3 rounded-xl border space-y-2 ${
                      m.actionProposal.type === 'WHATSAPP_SUMMARY'
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                        : 'border-amber-300 bg-amber-50 text-[#1a1c1e]'
                    }`}>
                      <div className="flex items-center gap-1.5 font-bold text-xs">
                        {m.actionProposal.type === 'WHATSAPP_SUMMARY' ? (
                          <>
                            <MessageCircle className="w-3.5 h-3.5 text-emerald-600" />
                            <span className="text-emerald-900">{m.actionProposal?.title || ''}</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                            <span className="text-amber-900">{m.actionProposal?.title || ''}</span>
                          </>
                        )}
                      </div>

                      <div className="text-[11px] text-slate-700 space-y-0.5">
                        {m.actionProposal.details?.customerName && (
                          <div>Customer: <strong>{m.actionProposal.details.customerName}</strong></div>
                        )}
                        {m.actionProposal.details?.amount && (
                          <div>Amount: <strong>Rs. {m.actionProposal.details.amount}</strong></div>
                        )}
                        {m.actionProposal.details?.productName && (
                          <div>Product: <strong>{m.actionProposal.details.productName}</strong></div>
                        )}
                        {m.actionProposal.details?.quantity && (
                          <div>Quantity: <strong>{m.actionProposal.details.quantity}</strong></div>
                        )}
                        {m.actionProposal.details?.messageText && (
                          <div className="mt-1 p-2 bg-white rounded-lg border border-emerald-200 font-mono text-[10px] text-slate-800 break-words whitespace-pre-line">
                            {m.actionProposal.details.messageText}
                          </div>
                        )}
                      </div>

                      {m.actionProposal.type === 'WHATSAPP_SUMMARY' ? (
                        <div className="flex items-center gap-2 pt-2 border-t border-emerald-200">
                          <button
                            type="button"
                            onClick={() => handleConfirmAction(m.actionProposal!, m.id)}
                            disabled={executingActionIds.includes(m.id)}
                            className="flex-1 py-1.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold text-[11px] flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
                          >
                            <MessageCircle className="w-3.5 h-3.5" />
                            <span>واٹس ایپ پر کھولیں</span>
                            <ExternalLink className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (navigator.clipboard && m.actionProposal?.details?.messageText) {
                                navigator.clipboard.writeText(m.actionProposal.details.messageText);
                              }
                            }}
                            className="py-1.5 px-2.5 bg-white border border-emerald-300 hover:bg-emerald-50 text-emerald-800 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                            title="Copy text"
                          >
                            <Copy className="w-3 h-3" />
                            <span>کاپی</span>
                          </button>
                        </div>
                      ) : (
                        <>
                          {m.actionProposal.status === 'pending' && (
                            <div className="flex items-center gap-2 pt-2 border-t border-amber-200">
                              <button
                                type="button"
                                onClick={() => handleConfirmAction(m.actionProposal!, m.id)}
                                disabled={executingActionIds.includes(m.id)}
                                className="flex-1 py-1.5 px-3 bg-[#0a2e2a] hover:bg-[#0d3b36] text-[#00f2ad] rounded-lg font-bold text-[11px] flex items-center justify-center gap-1 shadow-xs cursor-pointer"
                              >
                                <Check className="w-3 h-3" />
                                <span>{executingActionIds.includes(m.id) ? 'محفوظ ہو رہا ہے…' : t('btnConfirm', profile.preferredLanguage)}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCancelAction(m.id)}
                                className="py-1.5 px-3 bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 rounded-lg text-[11px] font-medium cursor-pointer"
                              >
                                {t('btnCancel', profile.preferredLanguage)}
                              </button>
                            </div>
                          )}

                          {m.actionProposal.status === 'confirmed' && (
                            <div className="text-[#0a5e54] font-bold text-[11px] flex items-center gap-1 pt-1">
                              <Check className="w-3.5 h-3.5 text-[#00f2ad]" />
                              <span>{t('entrySavedToBooks', profile.preferredLanguage)}</span>
                            </div>
                          )}

                          {m.actionProposal.status === 'cancelled' && (
                            <div className="text-slate-500 italic text-[11px] pt-1">
                              {t('entryCancelled', profile.preferredLanguage)}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <div className="mt-1.5 flex items-center justify-end gap-1.5 text-[10px] text-[#9ca3af]">
                    <span>{m.timestamp}</span>
                    {isMunshi && (
                      <button
                        onClick={() => speakText(m.text, profile.preferredLanguage)}
                        className="hover:text-[#0a5e54] p-0.5"
                        title="Play audio"
                      >
                        <Volume2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {isLoading && (
            <div className="flex items-center gap-2 text-xs text-[#6b7280] italic">
              <span className="w-2 h-2 rounded-full bg-[#00f2ad] animate-bounce" />
              <span className="w-2 h-2 rounded-full bg-[#00f2ad] animate-bounce delay-100" />
              <span className="w-2 h-2 rounded-full bg-[#00f2ad] animate-bounce delay-200" />
              <span>{t('munshiThinking', profile.preferredLanguage)}</span>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Area with Paperclip Attachment System */}
        <div className="p-3 bg-white border-t border-[#e5e7eb] shrink-0 space-y-2 relative">
          {/* Hidden Mobile & Document Inputs */}
          <input
            ref={cameraAttachRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => handleSelectAttachment(e, 'paperclip_camera')}
          />
          <input
            ref={galleryAttachRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => handleSelectAttachment(e, 'paperclip_gallery')}
          />
          <input
            ref={docAttachRef}
            type="file"
            accept=".pdf,.csv,.txt,application/pdf,text/csv,text/plain"
            className="hidden"
            onChange={(e) => handleSelectAttachment(e, 'paperclip_document')}
          />

          {attachmentError && (
            <div className="px-2.5 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] flex items-center justify-between gap-2">
              <span>{attachmentError}</span>
              <button type="button" onClick={() => setAttachmentError(null)} className="font-bold cursor-pointer">
                ✕
              </button>
            </div>
          )}

          {activeAttachedDocument && !pendingAttachment && (
            <div className="px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] flex items-center justify-between gap-2">
              <span className="truncate font-semibold">
                Q&A Context: {activeAttachedDocument.originalFilename}
              </span>
              <button
                type="button"
                onClick={() => setActiveAttachedDocument(null)}
                className="text-emerald-700 hover:underline font-bold cursor-pointer shrink-0"
              >
                Clear
              </button>
            </div>
          )}

          {/* Pre-send Attachment Preview Strip */}
          {pendingAttachment && (
            <div className="p-2 rounded-xl bg-slate-50 border border-emerald-200 flex items-center gap-2.5">
              {pendingAttachment.previewDataUrl ? (
                <img
                  src={pendingAttachment.previewDataUrl}
                  alt={pendingAttachment.filename}
                  className="w-11 h-11 rounded-lg object-cover border border-slate-200 shrink-0"
                />
              ) : (
                <div className="w-11 h-11 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-slate-900 truncate">{pendingAttachment.filename}</div>
                <div className="text-[10px] text-slate-500">
                  {(pendingAttachment.sizeBytes / 1024).toFixed(1)} KB • Ready to analyze
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPendingAttachment(null)}
                className="p-1.5 rounded-lg hover:bg-rose-100 text-rose-600 cursor-pointer"
                title="Remove attachment"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Paperclip Popover Menu */}
          {showAttachMenu && (
            <div className="absolute bottom-16 left-3 right-3 sm:right-auto sm:w-64 bg-white border border-slate-200 rounded-2xl shadow-xl p-2 z-20 space-y-1">
              <button
                type="button"
                onClick={() => cameraAttachRef.current?.click()}
                className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 text-slate-800 text-xs font-semibold flex items-center gap-2.5 cursor-pointer text-start"
              >
                <Camera className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{t('attachCameraOption', lang)}</span>
              </button>
              <button
                type="button"
                onClick={() => galleryAttachRef.current?.click()}
                className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 text-slate-800 text-xs font-semibold flex items-center gap-2.5 cursor-pointer text-start"
              >
                <ImageIcon className="w-4 h-4 text-teal-600 shrink-0" />
                <span>{t('attachGalleryOption', lang)}</span>
              </button>
              <button
                type="button"
                onClick={() => docAttachRef.current?.click()}
                className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 text-slate-800 text-xs font-semibold flex items-center gap-2.5 cursor-pointer text-start"
              >
                <FileText className="w-4 h-4 text-indigo-600 shrink-0" />
                <span>{t('attachPdfDocOption', lang)}</span>
              </button>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSendMessage(inputMessage);
            }}
            className="flex items-center gap-1.5"
          >
            <button
              type="button"
              id="ai-munshi-paperclip-btn"
              onClick={() => setShowAttachMenu((v) => !v)}
              className={`p-2.5 rounded-xl border transition-colors cursor-pointer ${
                showAttachMenu || pendingAttachment
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-slate-50 text-slate-600 border-[#e5e7eb] hover:bg-emerald-50 hover:text-emerald-700'
              }`}
              title={t('attachDocumentLabel', lang)}
            >
              <Paperclip className="w-4 h-4" />
            </button>

            {voiceSupported && (
              <button
                type="button"
                onClick={isListening ? stopListening : startListening}
                className={`p-2.5 rounded-xl transition-all ${
                  isListening
                    ? 'bg-red-600 text-white animate-pulse'
                    : 'bg-[#00f2ad1a] text-[#0a5e54] border border-[#00f2ad33] hover:bg-[#00f2ad33]'
                }`}
                title={isListening ? 'Stop Listening' : 'Press to Speak (Boliye)'}
              >
                {isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>
            )}

            <input
              type="text"
              value={inputMessage}
              onChange={(e) => setInputMessage(e.target.value)}
              placeholder={
                pendingAttachment
                  ? pickLang(lang, {
                      ur: 'سوال لکھیں یا خالی بھیجیں...',
                      sd: 'سوال لکو يا خالي موڪليو...',
                      pa: 'سوال لکھو یا اینویں بھیجو...',
                      ps: 'پوښتنه ولیکئ یا تش یې ولېږئ...',
                      en: 'Ask about this document or tap Send...',
                    })
                  : t('inputMunshiPlaceholder', profile.preferredLanguage)
              }
              className="flex-1 min-w-0 px-3 py-2 text-xs border border-[#e5e7eb] rounded-xl focus:outline-none focus:border-[#00f2ad] focus:ring-1 focus:ring-[#00f2ad] bg-[#f9fafb]"
            />

            <button
              type="submit"
              disabled={(!inputMessage.trim() && !pendingAttachment) || isLoading}
              className="p-2.5 rounded-xl bg-[#0a2e2a] hover:bg-[#0d3b36] disabled:opacity-40 text-[#00f2ad] font-bold shadow-xs transition-colors cursor-pointer"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>

      {/* Original R2 Document Lightbox Preview */}
      {docPreviewModal && (
        <div className="fixed inset-0 z-60 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[88vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="p-3 bg-slate-900 text-white flex items-center justify-between">
              <span className="text-xs font-bold truncate">{docPreviewModal.filename}</span>
              <div className="flex items-center gap-2">
                <a
                  href={docPreviewModal.objectUrl}
                  download={docPreviewModal.filename}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold"
                >
                  Download
                </a>
                <button
                  type="button"
                  onClick={closeDocPreviewModal}
                  className="p-1 rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-3 bg-slate-100 flex items-center justify-center">
              {docPreviewModal.mimeType.startsWith('image/') ? (
                <img
                  src={docPreviewModal.objectUrl}
                  alt={docPreviewModal.filename}
                  className="max-w-full max-h-[70vh] object-contain rounded-lg"
                />
              ) : (
                <iframe
                  src={docPreviewModal.objectUrl}
                  title={docPreviewModal.filename}
                  className="w-full h-[68vh] rounded-lg border border-slate-300 bg-white"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
