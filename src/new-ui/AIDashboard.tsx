import React, { useState, useEffect, useRef } from 'react';
import { Send, Package, BookOpen, DollarSign, Settings } from 'lucide-react';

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
        const u = new SpeechSynthesisUtterance(last.text.replace(/[*#_]/g, ''));
        u.lang = 'ur-PK';
        window.speechSynthesis.speak(u);
      }
    }
  }, [messages]);

  const addMessage = (role: string, text: string) => {
    setMessages(prev => [...prev, { id: Date.now().toString(), role, text, time: new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) }]);
  };

  const handleSend = async (text: string) => {
    if (!text.trim()) return;
    addMessage('user', text);
    setInput('');
    setIsLoading(true);
    const msg = text.toLowerCase();

    try {
      // ==========================================
      // 1. UDHAAR (CREDIT) ENGINE - Auto Creates Customer
      // ==========================================
      const udhaarMatch = text.match(/([a-zA-Z\u0600-\u06FF\s]+)\s*ko\s*(\d+)\s*(?:ka|ki|ke)?\s*(?:udhaar|udhar|ادھار)/i) || text.match(/([a-zA-Z\u0600-\u06FF\s]+)\s*ko\s*(?:udhaar|udhar|ادھار)\s*(\d+)/i);
      if (udhaarMatch || msg.includes('ادھار') || msg.includes('udhaar')) {
        let cName = udhaarMatch ? udhaarMatch[1].replace(/ko|کو/g, '').trim() : 'Unknown';
        let amt = udhaarMatch ? parseInt(udhaarMatch[2] || udhaarMatch[3]) : 500;
        
        addMessage('assistant', `جناب، ${cName} کا ${amt} روپے ادھار محفوظ کر رہا ہوں...`);

        // 1. Get all customers
        const cRes = await fetch('/api/customers');
        const cData = await cRes.json();
        const customers = Array.isArray(cData) ? cData : (cData.customers || []);
        let customer = customers.find((c:any) => (c.name||'').toLowerCase() === cName.toLowerCase());

        // 2. If not found, auto-create
        if (!customer) {
          const newCRes = await fetch('/api/customers', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ name: cName, phone: '0000000000', email: `${cName.toLowerCase()}@asanibiz.pk`, address: 'Local Shop' })
          });
          const newCData = await newCRes.json();
          customer = newCData.customer || newCData;
        }
        
        const cId = customer?.id || customer?.customer_id;
        if (!cId) throw new Error('Customer ID generate nahi ho saki.');

        // 3. Add Udhaar
        const uRes = await fetch('/api/financial/customer-payment', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ 
            customerId: cId, 
            customerName: cName, 
            amountPkr: amt, 
            amount: amt, // Sent as fallback
            paymentMethod: 'Credit', 
            notes: 'Added via AI Munshi' 
          })
        });

        if (uRes.ok) {
            addMessage('assistant', `✅ کامیابی! ${cName} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`);
        } else {
            const errData = await uRes.json().catch(() => ({}));
            throw new Error(errData.error || errData.message || 'Server ne request reject kar di.');
        }
        
        setIsLoading(false); return;
      }

      // ==========================================
      // 2. EXPENSE (KHARCHA) ENGINE
      // ==========================================
      if (msg.includes('kharcha') || msg.includes('kharch') || msg.includes('خرچ') || msg.includes('اخراجات')) {
        const expMatch = text.match(/(\d+)/);
        const amt = expMatch ? parseInt(expMatch[1]) : 100;
        addMessage('assistant', `جناب، ${amt} روپے کا خرچہ محفوظ کر رہا ہوں...`);
        
        const eRes = await fetch('/api/expenses', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ amountPkr: amt, category: 'General', notes: 'Added via AI Munshi' })
        });
        if (eRes.ok) addMessage('assistant', `✅ کامیابی! ${amt} روپے کا خرچہ محفوظ ہو گیا ہے۔`);
        else addMessage('assistant', `⚠️ خرچہ محفوظ نہیں ہو سکا۔`);
        setIsLoading(false); return;
      }

      // ==========================================
      // 3. STOCK CHECK ENGINE
      // ==========================================
      if (msg.includes('stock') || msg.includes('اسٹاک')) {
        const res = await fetch('/api/products');
        const data = await res.json();
        const products = Array.isArray(data) ? data : (data.products || []);
        if (products.length === 0) addMessage('assistant', 'جناب، آپ کے پاس ابھی کوئی پروڈکٹ موجود ہی نہیں ہے۔ برائے مہربانی پہلے پروڈکٹس شامل کریں۔');
        else {
          const low = products.filter((p:any) => p.stock <= (p.lowStockAlert || 5));
          if (low.length === 0) addMessage('assistant', `جناب، آپ کے پاس کل ${products.length} پروڈکٹس ہیں اور تمام کا اسٹاک بالکل ٹھیک ہے۔`);
          else addMessage('assistant', `جناب، ${low.length} پروڈکٹس کا اسٹاک کم ہو رہا ہے: ${low.map((p:any) => p.name).join(', ')}`);
        }
        setIsLoading(false); return;
      }

      // ==========================================
      // 4. DEFAULT FALLBACK (Chat)
      // ==========================================
      setTimeout(() => {
        addMessage('assistant', `جناب، میں آپ کی بات سمجھ گیا ہوں، لیکن ابھی میرے پاس اس کا مکمل ڈیٹا نہیں ہے۔ آپ مجھے سیل، ادھار یا اسٹاک کے بارے میں پوچھ سکتے ہیں۔`);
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
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><BookOpen size={20}/> <span className="hidden md:inline">Udhaar Ledger</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><Package size={20}/> <span className="hidden md:inline">Stock</span></button>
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
                <p className="text-center max-w-md">Mujhse koi bhi sawal poochein, ya koi kaam karwayein.</p>
             </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] md:max-w-[70%] p-4 rounded-2xl ${m.role === 'user' ? 'bg-green-600 text-white rounded-br-none' : 'bg-gray-800 text-gray-200 rounded-bl-none border border-gray-700'}`}>
                <p className="whitespace-pre-wrap">{m.text}</p><span className="text-[10px] opacity-50 mt-2 block">{m.time}</span>
              </div>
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
