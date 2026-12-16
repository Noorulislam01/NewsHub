function normalizeAnswer(text) {
  return String(text || '')
    .replace(/\\\r?\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\([*_#[\]])/g, '$1')
    .replace(/\r\n?/g, '\n');
}

function renderInline(text, keyPrefix) {
  const parts = String(text).split(/(\*\*[^*]+?\*\*|__[^_]+?__|\*[^*]+\*)/g).filter(Boolean);
  return parts.map((part, index) => {
    const bold = (part.startsWith('**') && part.endsWith('**')) || (part.startsWith('__') && part.endsWith('__'));
    const italic = part.startsWith('*') && part.endsWith('*') && part.length > 2 && !bold;
    if (bold) return <strong key={`${keyPrefix}-${index}`}>{part.slice(2, -2)}</strong>;
    if (italic) return <em key={`${keyPrefix}-${index}`}>{part.slice(1, -1)}</em>;
    return <span key={`${keyPrefix}-${index}`}>{part}</span>;
  });
}

// Renders the lightweight markdown Gemini answers arrive in (bold, headings,
// bullets, numbered lists) without pulling in a full markdown dependency.
export default function MarkdownText({ text }) {
  const lines = normalizeAnswer(text).split('\n');
  return (
    <div className="briefing-answer-text">
      {lines.map((line, index) => {
        if (!line.trim()) return <div className="briefing-answer-space" key={`space-${index}`} />;
        const heading = line.match(/^\s*#{1,3}\s+(.+)$/);
        if (heading) return <h4 key={`heading-${index}`}>{renderInline(heading[1], `heading-${index}`)}</h4>;
        const bullet = line.match(/^\s*[-*+•]\s+(.+)$/);
        if (bullet) {
          return <p className="briefing-answer-bullet" key={`bullet-${index}`}><span aria-hidden="true">•</span><span>{renderInline(bullet[1], `bullet-${index}`)}</span></p>;
        }
        const numbered = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
        if (numbered) {
          return <p className="briefing-answer-bullet" key={`number-${index}`}><span aria-hidden="true">{numbered[1]}.</span><span>{renderInline(numbered[2], `number-${index}`)}</span></p>;
        }
        return <p key={`paragraph-${index}`}>{renderInline(line, `paragraph-${index}`)}</p>;
      })}
    </div>
  );
}
