import { compact } from './domain.js';
import { parseInlineStickers } from './tools.js';

/** 只清理协议残壳、思考块与内联表情标记，不替模型重写语气或编造未发生的动作。 */
export function visibleSpeech(raw: string, max = 1_000): string {
  let text = raw
    .replace(/<\|(?:im_start|im_end|endoftext|eot_id|start_header_id|end_header_id)[^|]*\|>(?:assistant|system|user)?/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?(?:<\/tool_call>|$)/gi, '')
    // 连标签带里面的内心思考一起剥掉（含未闭合的半截 think 块），只留对外的可见正文。
    .replace(/<(?:think|thinking)\b[^>]*>[\s\S]*?(?:<\/(?:think|thinking)>|$)/gi, '')
    .replace(/<\/?(?:think|thinking|tool_response)\b[^>]*>/gi, '')
    .trim();
  if (/^```(?:json)?\s*\{/.test(text)) text = text.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text) as { text?: unknown; content?: unknown; response?: unknown; message?: unknown };
      const candidate = value.text ?? value.content ?? value.response ?? value.message;
      text = typeof candidate === 'string' ? candidate : '';
    } catch { return ''; }
  }
  return compact(parseInlineStickers(text).cleanText, max);
}

/** 把多行自然回复拆成 1–3 个聊天短气泡；单句或无换行文本始终只有一条。 */
export function splitBubbles(text: string, maxBubbles = 3): string[] {
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 1) return text.trim() ? [text.trim()] : [];
  if (lines.length <= maxBubbles && text.length <= 360 && lines.every((line) => line.length <= 160)) return lines;
  const size = Math.ceil(lines.length / maxBubbles);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += size) out.push(lines.slice(i, i + size).join('\n'));
  return out.filter(Boolean).slice(0, maxBubbles);
}

export function clipReceipt(text: string, max = 2_000): string {
  const clean = compact(text, 40_000);
  if (clean.length <= max) return clean;
  const head = Math.ceil(max * 0.7);
  return `${clean.slice(0, head)}\n…[中间内容已省略，完整结果仍保留在工具执行处]…\n${clean.slice(-(max - head - 40))}`;
}
