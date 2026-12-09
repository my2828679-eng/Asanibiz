import React, { useState, useEffect, useRef } from 'react';
import { Send, Package, BookOpen, DollarSign, Settings, FileText } from 'lucide-react';
import { jsPDF } from 'jspdf';

export default function AIDashboard() {
  const [messages, setMessages] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => { messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);
  
  useEffect(() => {
    if (messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === 'assistant' && last.text && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(last.text.replace(/[*#_✅⚠️📊📕📦💸📄]/g, '').substring(0, 200));
        u.lang = 'ur-PK';
        window.speechSynthesis.speak(u);
      }
    }
  }, [messages]);

  const addMessage = (role: string, text: string, isReport = false) => {
    setMessages(prev => [...prev, { id: Date.now().toString(), role, text, isReport, time: new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) }]);
  };

  const generatePDF = (text: string) => {
    const doc = new jsPDF();
    const date = new Date().toLocaleString();
    doc.setFontSize(18);
    doc.text("AsaniBiz - Business Report", 10, 20);
    doc.setFontSize(10);
    doc.text(`Date & Time: ${date}`, 10, 30);
    doc.line(10, 35, 200, 35);
    doc.setFontSize(12);
    const splitText = doc.splitTextToSize(text, 180);
    doc.text(splitText, 10, 45);
    doc.save(`AsaniBiz_Report_${Date.now()}.pdf`);
  };

  const handleSend = async (text: string) => {
    if (!text.trim()) return;
    addMessage('user', text);
    setInput('');
    setIsLoading(true);
    
    // Normalize text for easier matching
    const msg = text.toLowerCase().replace(/[?.,]/g, '').trim();

    try {
      // 0. GREETINGS
      if (msg.match(/\b(hi|hello|salam|اسلام|سلام|kaise ho|کیسے ہو|حال)\b/i)) {
        setTimeout(() => {
          addMessage('assistant', 'وعلیکم السلام جناب! میں بالکل ٹھیک ہوں۔ آپ بتائیں، کاروبار کی کیا مدد کرنی ہے؟');
          setIsLoading(false);
        }, 500);
        return;
      }

      // 1. PDF / REPORT GENERATION (Triggers on PDF, Report, Hisab, Print, Do)
      if (msg.match(/\b(pdf|report|رپورٹ|hisab|حساب|print|پرنٹ|nikalo|نکالو|do|دو)\b/i) && !msg.includes('udhar') && !msg.includes('stock')) {
        addMessage('assistant', 'جناب، مکمل رپورٹ تیار کر رہا ہوں...');
        let totalUdhaar = 0, totalSales = 0, totalExpense = 0;
        try {
          const cRes = await fetch('/api/customers'); const cData = await cRes.json();
          (Array.isArray(cData)?cData:cData.customers||[]).forEach((c:any) => { let bal = c.currentBalance || c.current_balance_paisa/100 || c.balance || 0; if (bal > 0) totalUdhaar += Number(bal); });
          const sRes = await fetch('/api/sales'); const sData = await sRes.json();
          (Array.isArray(sData)?sData:sData.sales||[]).forEach((s:any) => { totalSales += Number(s.totalAmountPkr || s.totalAmount || 0); });
          const eRes = await fetch('/api/expenses'); const eData = await eRes.json();
          (Array.isArray(eData)?eData:eData.expenses||[]).forEach((e:any) => { totalExpense += Number(e.amountPkr || e.amount || 0); });
        } catch(e) {}
        const profit = totalSales - totalExpense;
        const reportText = `📊 **کاروباری رپورٹ**\n\n📅 تاریخ: ${new Date().toLocaleDateString()}\n⏰ وقت: ${new Date().toLocaleTimeString()}\n\n💸 **کل سیلز:** Rs. ${totalSales.toLocaleString()}\n📕 **کل ادھار:** Rs. ${totalUdhaar.toLocaleString()}\n🧾 **کل اخراجات:** Rs. ${totalExpense.toLocaleString()}\n💰 **خالص منافع:** Rs. ${profit.toLocaleString()}\n\n(آپ نیچے دیے گئے بٹن سے اس رپورٹ کو PDF میں محفوظ کر سکتے ہیں)`;
        addMessage('assistant', reportText, true);
        setIsLoading(false); return;
      }

      // 2. SPECIFIC CUSTOMER UDHAAR CHECK (e.g., Ali ka udhar kitna hay)
      const nameMatch = text.match(/([a-zA-Z\u0600-\u06FF]+)\s*(?:ka|ki|kay|کا|کی|کے)\s*(?:udhar|udhaar|ادھار|khata|کھاتہ)/i);
      if (nameMatch && (msg.includes('kitn') || msg.includes('کتنا') || msg.includes('huwa') || msg.includes('ہوا') || msg.includes('check') || msg.includes('چیک'))) {
        const searchName = nameMatch[1].trim();
        addMessage('assistant', `جناب، ${searchName} کا کھاتہ چیک کر رہا ہوں...`);
        const cRes = await fetch('/api/customers');
        const cData = await cRes.json();
        const customers = Array.isArray(cData) ? cData : (cData.customers || []);
        const customer = customers.find((c:any) => (c.name||'').toLowerCase().includes(searchName.toLowerCase()));
        if (customer) {
           let bal = customer.currentBalance || customer.current_balance_paisa / 100 || customer.balance || 0;
           addMessage('assistant', `جناب، **${customer.name}** کا کل ادھار **Rs. ${Number(bal).toLocaleString()}** ہے۔`);
        } else {
           addMessage('assistant', `جناب، "${searchName}" نام کا کوئی کسٹمر نہیں ملا۔`);
        }
        setIsLoading(false); return;
      }

      // 3. TOTAL UDHAAR CHECK (Aaj ka udhar kitna hay)
      if ((msg.includes('udhar') || msg.includes('udhaar') || msg.includes('ادھار') || msg.includes('khata') || msg.includes('کھاتہ')) && (msg.includes('kitn') || msg.includes('کتنا') || msg.includes('total') || msg.includes('کل') || msg.includes('aaj') || msg.includes('آج'))) {
        addMessage('assistant', 'جناب، کل ادھار کا حساب لگا رہا ہوں...');
        const cRes = await fetch('/api/customers');
        const cData = await cRes.json();
        const customers = Array.isArray(cData) ? cData : (cData.customers || []);
        let totalUdhaar = 0;
        customers.forEach((c:any) => {
           let bal = c.currentBalance || c.current_balance_paisa / 100 || c.balance || 0;
           if (bal > 0) totalUdhaar += Number(bal);
        });
        addMessage('assistant', `جناب، آپ کا **کل بقایا ادھار Rs. ${totalUdhaar.toLocaleString()}** ہے۔`);
        setIsLoading(false); return;
      }

      // 4. ADD UDHAAR (Ali ko 500 udhaar likho)
      const udhaarMatch = text.match(/([a-zA-Z\u0600-\u06FF\s]+)\s*ko\s*(\d+)\s*(?:ka|ki|ke)?\s*(?:udhaar|udhar|ادھار)/i);
      if (udhaarMatch) {
        let cName = udhaarMatch[1].replace(/ko|کو/g, '').trim();
        let amt = parseInt(udhaarMatch[2]);
        addMessage('assistant', `جناب، ${cName} کا ${amt} روپے ادھار محفوظ کر رہا ہوں...`);
        
        const cRes = await fetch('/api/customers'); const cData = await cRes.json();
        let customer = (Array.isArray(cData)?cData:cData.customers||[]).find((c:any) => (c.name||'').toLowerCase() === cName.toLowerCase());
        if (!customer) {
          const newC = await fetch('/api/customers', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ name:cName, phone:'0000000000' }) }).then(r=>r.json());
          customer = newC.customer || newC;
        }
        const cId = customer?.id || customer?.customer_id;
        const uRes = await fetch('/api/financial/customer-payment', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ customerId:cId, customerName:cName, amountPkr:amt, amount:amt, paymentMethod:'Credit' }) });
        if (uRes.ok) addMessage('assistant', `✅ کامیابی! ${cName} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`);
        else throw new Error("Udhaar API error");
        setIsLoading(false); return;
      }

      // 5. STOCK CHECK (Stock may kia para huwa hay / Stock dekho)
      if ((msg.includes('stock') || msg.includes('stok') || msg.includes('اسٹاک') || msg.includes('سٹاک')) && !msg.includes('add') && !msg.includes('شامل')) {
        addMessage('assistant', 'جناب، اسٹاک چیک کر رہا ہوں...');
        const res = await fetch('/api/products'); const data = await res.json();
        const products = Array.isArray(data) ? data : (data.products || []);
        if (products.length === 0) addMessage('assistant', 'جناب، آپ کے پاس ابھی کوئی پروڈکٹ موجود ہی نہیں ہے۔ برائے مہربانی پہلے پروڈکٹس شامل کریں۔');
        else {
          let list = products.map((p:any) => `- ${p.name}: ${p.stock} عدد`).join('\n');
          addMessage('assistant', `جناب، اسٹاک میں یہ اشیاء موجود ہیں:\n\n${list}`);
        }
        setIsLoading(false); return;
      }

      // 6. ADD STOCK (10 chini add karo stock mein)
      if ((msg.includes('add') || msg.includes('شامل')) && (msg.includes('stock') || msg.includes('stok') || msg.includes('اسٹاک') || msg.includes('سٹاک'))) {
        // Extract first number and the following word
        const addMatch = text.match(/(\d+)\s*(?:kg|pcs|bori)?\s*([a-zA-Z\u0600-\u06FF]+)/i);
        if (addMatch) {
          let qty = parseInt(addMatch[1]);
          let name = addMatch[2].trim();
          addMessage('assistant', `جناب، ${qty} ${name} اسٹاک میں شامل کر رہا ہوں...`);
          const aRes = await fetch('/api/products', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ name:name, stock:qty, purchasePricePkr:0, salePricePkr:0 }) });
          if (aRes.ok) addMessage('assistant', `✅ کامیابی! ${name} اسٹاک میں شامل ہو گیا۔`);
          else throw new Error("Stock API error");
        } else {
          addMessage('assistant', 'جناب، اسٹاک میں شامل کرنے کے لیے یوں لکھیں: "10 chini add karo"');
        }
        setIsLoading(false); return;
      }

      // 7. SALE (2 chini ki sale karo)
      if (msg.includes('sale') || msg.includes('sell') || msg.includes('بیچ') || msg.includes('bech')) {
        const saleMatch = text.match(/(\d+)\s*(?:kg|pcs|عدد)?\s*([a-zA-Z\u0600-\u06FF\s]+)\s*(?:ki|ka)?\s*(?:sale|sell|bech|بیچ)/i);
        if (saleMatch) {
          let qty = parseInt(saleMatch[1]); let pName = saleMatch[2].replace(/ki|ka|بیچ|sale|sell/g, '').trim();
          addMessage('assistant', `جناب، ${qty} ${pName} کی سیل کا بل بنا رہا ہوں...`);
          const pRes = await fetch('/api/products'); const pData = await pRes.json();
          const prod = (Array.isArray(pData)?pData:pData.products||[]).find((p:any) => (p.name||'').toLowerCase().includes(pName.toLowerCase()));
          if (!prod) addMessage('assistant', `⚠️ معذرت، "${pName}" نام کا کوئی پروڈکٹ اسٹاک میں نہیں ملا۔`);
          else {
             const price = prod.salePricePkr || prod.sale_price || prod.price || 0;
             const sRes = await fetch('/api/sales', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ items:[{ productId: prod.id, quantity: qty, price: price }], totalAmountPkr: price * qty, paymentMethod: 'Cash' }) });
             if (sRes.ok) addMessage('assistant', `✅ کامیابی! ${qty} ${prod.name} کی سیل ہو گئی۔ (کل رقم: Rs. ${price * qty})`);
             else throw new Error("Sale API error");
          }
        } else {
          addMessage('assistant', 'جناب، سیل کے لیے برائے مہربانی مقدار اور پروڈکٹ کا نام لکھیں۔ جیسے: "2 chini ki sale karo"۔');
        }
        setIsLoading(false); return;
      }

      // 8. EXPENSE (200 ka kharcha likho)
      if (msg.includes('kharcha') || msg.includes('kharch') || msg.includes('خرچ') || msg.includes('اخراجات')) {
        const expMatch = text.match(/(\d+)/);
        const amt = expMatch ? parseInt(expMatch[1]) : 0;
        if (amt > 0) {
          addMessage('assistant', `جناب، ${amt} روپے کا خرچہ لکھ رہا ہوں...`);
          const eRes = await fetch('/api/expenses', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ amountPkr:amt, amount:amt, category:'General', notes:'AI Munshi' }) });
          if (eRes.ok) addMessage('assistant', `✅ کامیابی! ${amt} روپے کا خرچہ محفوظ ہو گیا۔`);
          else throw new Error("Expense API error");
        } else {
          addMessage('assistant', 'جناب، خرچہ لکھنے کے لیے رقم بتائیں۔ جیسے: "200 ka kharcha likho"۔');
        }
        setIsLoading(false); return;
      }

      // FALLBACK
      setTimeout(() => {
        addMessage('assistant', `جناب، میں نے سمجھنے کی کوشش کی لیکن ڈیٹا نہیں ملا۔ آپ یہ کمانڈز استعمال کر سکتے ہیں:\n1. "Ali ko 500 udhaar likho"\n2. "Aaj ka udhar kitna hay"\n3. "Ali ka udhar kitna hay"\n4. "Stock may kia para hay"\n5. "10 chini add karo"\n6. "PDF banao"`);
        setIsLoading(false);
      }, 1000);

    } catch (error: any) {
      addMessage('assistant', `⚠️ معذرت، کام مکمل نہیں ہو سکا۔ وجہ: ${error.message}`);
      setIsLoading(false);
    }
  };

  return (
    <div className="flex h-screen bg-gray-900 text-white font-sans">
      <div className="w-16 md:w-64 bg-gray-950 border-r border-gray-800 flex flex-col items-center md:items-stretch py-4">
        <div className="px-4 mb-8 hidden md:block">
          <h1 className="text-xl font-bold bg-gradient-to-r from-green-400 to-blue-500 bg-clip-text text-transparent">AsaniBiz AI</h1>
          <p className="text-xs text-gray-500 mt-1">Digital Munshi</p>
        </div>
        <nav className="flex-1 space-y-2 px-2">
          <button className="flex items-center gap-3 w-full p-3 rounded-lg bg-gray-800 text-green-400"><DollarSign size={20}/> <span className="hidden md:inline">Sales</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><BookOpen size={20}/> <span className="hidden md:inline">Udhaar</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><Package size={20}/> <span className="hidden md:inline">Stock</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><FileText size={20}/> <span className="hidden md:inline">Reports</span></button>
        </nav>
        <div className="px-2 mb-4"><button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><Settings size={20}/> <span className="hidden md:inline">Settings</span></button></div>
      </div>

      <div className="flex-1 flex flex-col relative">
        <header className="h-16 border-b border-gray-800 flex items-center px-6 bg-gray-900/50 backdrop-blur">
          <div className="flex items-center gap-3"><div className="w-3 h-3 bg-green-500 rounded-full animate-pulse"></div><span className="font-medium">AI Munshi Active</span></div>
        </header>

        <div className="flex-1 overflow-y-auto p-4 md:p-8 space-y-6">
          {messages.length === 0 && (
             <div className="h-full flex flex-col items-center justify-center text-gray-500">
                <div className="w-20 h-20 bg-gray-800 rounded-2xl flex items-center justify-center mb-4"><Package size={40} className="text-green-500"/></div>
                <h2 className="text-2xl font-bold text-white mb-2">Main Aapka Munshi Hoon</h2>
                <p className="text-center max-w-md">Mujhse sari karobar ki commands dein.</p>
             </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
              <div className={`max-w-[85%] md:max-w-[70%] p-4 rounded-2xl ${m.role === 'user' ? 'bg-green-600 text-white rounded-br-none' : 'bg-gray-800 text-gray-200 rounded-bl-none border border-gray-700'}`}>
                <p className="whitespace-pre-wrap">{m.text}</p>
                <span className="text-[10px] opacity-50 mt-2 block">{m.time}</span>
              </div>
              {m.isReport && (
                <button onClick={() => generatePDF(m.text)} className="mt-2 flex items-center gap-2 bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded-lg text-sm transition-colors">
                  <FileText size={16} /> Download PDF Report
                </button>
              )}
            </div>
          ))}
          {isLoading && (<div className="flex justify-start"><div className="bg-gray-800 p-4 rounded-2xl rounded-bl-none flex gap-1"><div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce"></div><div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce" style={{animationDelay: '0.2s'}}></div><div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce" style={{animationDelay: '0.4s'}}></div></div></div>)}
          <div ref={messagesEndRef} />
        </div>

        <div className="p-4 border-t border-gray-800 bg-gray-900">
          <form onSubmit={(e) => { e.preventDefault(); handleSend(input); }} className="max-w-4xl mx-auto relative flex items-center">
            <input type="text" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Kuch likhein... (e.g., Ali ko 500 udhaar likho)" className="w-full bg-gray-800 text-white rounded-full py-4 pl-6 pr-14 focus:outline-none focus:ring-2 focus:ring-green-500 border border-gray-700" />
            <button type="submit" className="absolute right-2 p-2 bg-green-600 rounded-full hover:bg-green-500 transition-colors"><Send size={20} /></button>
          </form>
        </div>
      </div>
    </div>
  );
}
