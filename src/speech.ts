import { compact } from './domain.js';

/** 只清理协议残壳，不替模型重写语气或编造未发生的动作。 */
export function visibleSpeech(raw: string, max = 1_000): string {
  let text = raw
    .replace(/<\|(?:im_start|im_end|endoftext|eot_id|start_header_id|end_header_id)[^|]*\|>(?:assistant|system|user)?/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?(?:<\/tool_call>|$)/gi, '')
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
  return compact(text, max);
}

export function clipReceipt(text: string, max = 4_000): string {
  const clean = compact(text, 40_000);
  if (clean.length <= max) return clean;
  const head = Math.ceil(max * 0.7);
  return `${clean.slice(0, head)}\n…[中间内容已省略，完整结果仍保留在工具执行处]…\n${clean.slice(-(max - head - 40))}`;
}
