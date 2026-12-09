import React, { useState, useEffect, useRef } from 'react';
import { Send, Mic, Package, BookOpen, DollarSign, Settings } from 'lucide-react';

export default function AIDashboard() {
  const [messages, setMessages] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Voice Output
  useEffect(() => {
    if (messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === 'assistant' && last.text) {
        if ('speechSynthesis' in window) {
          window.speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(last.text.replace(/[*#_]/g, ''));
          u.lang = 'ur-PK';
          u.rate = 0.95;
          window.speechSynthesis.speak(u);
        }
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

    // 1. STOCK LOGIC (Fix for empty stock)
    if (msg.includes('stock') || msg.includes('اسٹاک')) {
      try {
        const res = await fetch('/api/products');
        const data = await res.json();
        const products = data.products || data || [];
        
        if (products.length === 0) {
          addMessage('assistant', 'جناب، آپ کے پاس ابھی کوئی پروڈکٹ موجود ہی نہیں ہے۔ برائے مہربانی پہلے پروڈکٹس شامل کریں۔');
        } else {
          const lowStock = products.filter((p: any) => p.stock <= (p.lowStockAlert || 5));
          if (lowStock.length === 0) {
             addMessage('assistant', `جناب، آپ کے پاس کل ${products.length} پروڈکٹس ہیں اور تمام کا اسٹاک بالکل ٹھیک ہے۔`);
          } else {
             addMessage('assistant', `جناب، ${lowStock.length} پروڈکٹس کا اسٹاک کم ہو رہا ہے: ${lowStock.map((p:any) => p.name).join(', ')}`);
          }
        }
      } catch (e) {
        addMessage('assistant', 'معذرت، اسٹاک چیک کرنے میں مسئلہ آ گیا۔');
      }
      setIsLoading(false);
      return;
    }

    // 2. UDHAAR LOGIC (Fix for API requirements)
    const udhaarMatch = text.match(/([a-zA-Z\u0600-\u06FF\s]+)\s*ko\s*(\d+)\s*(?:ka|ki|ke)?\s*(?:udhaar|udhar|ادھار)/i);
    if (udhaarMatch) {
      const cName = udhaarMatch[1].trim();
      const amt = parseInt(udhaarMatch[2]);
      addMessage('assistant', `جناب، ${cName} کا ${amt} روپے ادھار محفوظ کر رہا ہوں...`);

      try {
        // First, get or create customer
        let cId = null;
        const cRes = await fetch('/api/customers');
        const cData = await cRes.json();
        const customers = cData.customers || cData || [];
        let existing = customers.find((c:any) => (c.name||'').toLowerCase() === cName.toLowerCase());
        
        if (existing) {
          cId = existing.id;
        } else {
          const newCRes = await fetch('/api/customers', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ name: cName, phone: '0000000000', type: 'customer' }) // Added phone as fallback
          });
          const newCData = await newCRes.json();
          cId = newCData.id || (newCData.customer && newCData.customer.id);
        }

        if (!cId) throw new Error('Customer ID nahi mili');

        // Now add Udhaar
        const uRes = await fetch('/api/financial/customer-payment', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ 
            customerId: cId, 
            customerName: cName, 
            amountPkr: amt, 
            paymentMethod: 'Credit', 
            notes: 'AI Munshi se udhaar' 
          })
        });

        if (uRes.ok) {
          addMessage('assistant', `✅ کامیابی! ${cName} کے کھاتے میں ${amt} روپے کا ادھار محفوظ ہو گیا ہے۔`);
        } else {
          const err = await uRes.json();
          addMessage('assistant', `⚠️ ادھار محفوظ نہیں ہو سکا۔ وجہ: ${err.error || 'API Error'}`);
        }
      } catch (e: any) {
        addMessage('assistant', `⚠️ مسئلہ: ${e.message}`);
      }
      setIsLoading(false);
      return;
    }

    // Default Fallback (No AI API call right now to keep it 100% free and avoid errors)
    setTimeout(() => {
      addMessage('assistant', `جناب، میں آپ کی بات سمجھ گیا ہوں، لیکن ابھی میرے پاس اس کا مکمل ڈیٹا نہیں ہے۔ آپ مجھے سیل، ادھار یا اسٹاک کے بارے میں پوچھ سکتے ہیں۔`);
      setIsLoading(false);
    }, 1000);
  };

  return (
    <div className="flex h-screen bg-gray-900 text-white font-sans">
      {/* SIDEBAR */}
      <div className="w-16 md:w-64 bg-gray-950 border-r border-gray-800 flex flex-col items-center md:items-stretch py-4 transition-all">
        <div className="px-4 mb-8 hidden md:block">
          <h1 className="text-xl font-bold bg-gradient-to-r from-green-400 to-blue-500 bg-clip-text text-transparent">AsaniBiz AI</h1>
          <p className="text-xs text-gray-500 mt-1">Digital Munshi</p>
        </div>
        <nav className="flex-1 space-y-2 px-2">
          <button className="flex items-center gap-3 w-full p-3 rounded-lg bg-gray-800 text-green-400"><DollarSign size={20}/> <span className="hidden md:inline">Sales</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><BookOpen size={20}/> <span className="hidden md:inline">Udhaar Ledger</span></button>
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><Package size={20}/> <span className="hidden md:inline">Stock</span></button>
        </nav>
        <div className="px-2 mb-4">
          <button className="flex items-center gap-3 w-full p-3 rounded-lg hover:bg-gray-800 text-gray-400"><Settings size={20}/> <span className="hidden md:inline">Settings</span></button>
        </div>
      </div>

      {/* MAIN CHAT AREA */}
      <div className="flex-1 flex flex-col relative">
        {/* Header */}
        <header className="h-16 border-b border-gray-800 flex items-center px-6 bg-gray-900/50 backdrop-blur">
          <div className="flex items-center gap-3">
            <div className="w-3 h-3 bg-green-500 rounded-full animate-pulse"></div>
            <span className="font-medium">AI Munshi Active</span>
          </div>
        </header>

        {/* Messages */}
        <div className="flex-1 overflow-y-auto p-4 md:p-8 space-y-6">
          {messages.length === 0 && (
             <div className="h-full flex flex-col items-center justify-center text-gray-500">
                <div className="w-20 h-20 bg-gray-800 rounded-2xl flex items-center justify-center mb-4"><Package size={40} className="text-green-500"/></div>
                <h2 className="text-2xl font-bold text-white mb-2">Main Aapka Munshi Hoon</h2>
                <p className="text-center max-w-md">Mujhse koi bhi sawal poochein, ya koi kaam karwayein. (Jaise: "Ali ko 500 udhaar likho", "Stock check karo")</p>
             </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] md:max-w-[70%] p-4 rounded-2xl ${m.role === 'user' ? 'bg-green-600 text-white rounded-br-none' : 'bg-gray-800 text-gray-200 rounded-bl-none border border-gray-700'}`}>
                <p className="whitespace-pre-wrap">{m.text}</p>
                <span className="text-[10px] opacity-50 mt-2 block">{m.time}</span>
              </div>
            </div>
          ))}
          {isLoading && (
             <div className="flex justify-start">
                <div className="bg-gray-800 p-4 rounded-2xl rounded-bl-none flex gap-1">
                   <div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce"></div>
                   <div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce" style={{animationDelay: '0.2s'}}></div>
                   <div className="w-2 h-2 bg-gray-500 rounded-full animate-bounce" style={{animationDelay: '0.4s'}}></div>
                </div>
             </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Area */}
        <div className="p-4 border-t border-gray-800 bg-gray-900">
          <form onSubmit={(e) => { e.preventDefault(); handleSend(input); }} className="max-w-4xl mx-auto relative flex items-center">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Kuch likhein... (e.g., Ali ko 500 udhaar likho)"
              className="w-full bg-gray-800 text-white rounded-full py-4 pl-6 pr-14 focus:outline-none focus:ring-2 focus:ring-green-500 border border-gray-700"
            />
            <button type="submit" className="absolute right-2 p-2 bg-green-600 rounded-full hover:bg-green-500 transition-colors">
              <Send size={20} />
            </button>
          </form>
          <p className="text-center text-xs text-gray-500 mt-2">AI Munshi 100% Free & Local Rules Active</p>
        </div>
      </div>
    </div>
  );
}
