import { useEffect, useRef, useState } from 'react';
import { getAuthHeaders } from '../utils/auth';
import { HELP_FAQ, HELP_GREETING } from '../utils/helpFaq';

// Same limit the server enforces per message (chatAssistant.MAX_MESSAGE_CHARS)
const MAX_MESSAGE_CHARS = 500;

const AI_OFF_REPLY =
  'የጽሑፍ ጥያቄ ለጊዜው አይሰራም። ከላይ ካሉት ጥያቄዎች ይምረጡ ወይም @LightBingoSupport ያግኙ።';
const TOO_MANY_REPLY = 'ብዙ ጥያቄዎች ልከዋል። እባክዎ ትንሽ ቆይተው ይሞክሩ።';
const NETWORK_REPLY = 'ግንኙነት አልተሳካም። እባክዎ እንደገና ይሞክሩ።';

// Help chat: a 💬 button that opens a panel. The question buttons answer
// instantly from utils/helpFaq.js; a typed question goes to the AI assistant
// (/api/chat) along with the conversation so far.
export default function HelpChat() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([{ role: 'assistant', content: HELP_GREETING }]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [aiOff, setAiOff] = useState(false);
  const listRef = useRef(null);

  // Keep the newest message in view
  useEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, sending, open]);

  const askFaq = ({ question, answer }) => {
    setMessages(prev => [...prev, { role: 'user', content: question }, { role: 'assistant', content: answer }]);
  };

  const askAi = async (e) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending || aiOff) return;

    const history = [...messages, { role: 'user', content: text }];
    setMessages(history);
    setInput('');
    setSending(true);

    let reply;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ messages: history }),
      });
      if (res.status === 503) {
        setAiOff(true);
        reply = AI_OFF_REPLY;
      } else if (res.status === 429) {
        reply = TOO_MANY_REPLY;
      } else {
        const data = await res.json();
        reply = data.reply || NETWORK_REPLY;
      }
    } catch {
      reply = NETWORK_REPLY;
    }
    setMessages(prev => [...prev, { role: 'assistant', content: reply }]);
    setSending(false);
  };

  return (
    <>
      <button
        type="button"
        className="help-chat-fab"
        onClick={() => setOpen(true)}
        aria-label="እገዛ (Help)"
      >
        💬
      </button>

      {open && (
        <div className="help-chat-backdrop" onClick={() => setOpen(false)}>
          <div
            className="help-chat-panel"
            role="dialog"
            aria-label="የLight Bingo ረዳት"
            onClick={e => e.stopPropagation()}
          >
            <div className="help-chat-header">
              <span>💬 እገዛ (Help)</span>
              <button type="button" className="help-chat-close" onClick={() => setOpen(false)} aria-label="ዝጋ (Close)">
                ✕
              </button>
            </div>

            <div className="help-chat-messages" ref={listRef} aria-live="polite">
              {messages.map((m, i) => (
                <div key={i} className={`help-chat-bubble is-${m.role}`}>{m.content}</div>
              ))}
              {sending && <div className="help-chat-bubble is-assistant is-typing">…</div>}
            </div>

            <div className="help-chat-faq">
              {HELP_FAQ.map(item => (
                <button key={item.question} type="button" className="help-chat-chip" onClick={() => askFaq(item)}>
                  {item.question}
                </button>
              ))}
            </div>

            <form className="help-chat-input-row" onSubmit={askAi}>
              <input
                className="help-chat-input"
                value={input}
                onChange={e => setInput(e.target.value)}
                maxLength={MAX_MESSAGE_CHARS}
                placeholder={aiOff ? 'ከላይ ካሉት ጥያቄዎች ይምረጡ' : 'ጥያቄዎን ይጻፉ…'}
                disabled={aiOff}
              />
              <button type="submit" className="help-chat-send" disabled={!input.trim() || sending || aiOff} aria-label="ላክ (Send)">
                ➤
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
