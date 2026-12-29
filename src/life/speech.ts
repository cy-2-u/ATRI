import type { Bubble } from '../db/store.js';
import { isRecord } from '../util.js';

export interface ParsedSpeech {
  bubbles: Bubble[];
  warnings: string[];
}

type StickerResolver = (q: string) => string | undefined;

/** 把单个 text/sticker/image 描述规整为 Bubble；解析不到的 sticker 直接丢弃，绝不硬塞未知 slug。 */
function toBubble(v: unknown, resolveSticker?: StickerResolver): Bubble | undefined {
  if (typeof v === 'string') {
    const parsed = inlineMarkupBubbles(v, resolveSticker);
    const texts = parsed.filter((b) => b.type === 'text' && b.text);
    return texts.length ? { type: 'text', text: texts.map((b) => b.text).join(' ') } : undefined;
  }
  if (!isRecord(v)) return undefined;
  const type = String(v.type ?? '');
  if (type === 'text' || typeof v.text === 'string') {
    const t = cleanMarkupText(String(v.text ?? ''), resolveSticker).text;
    return t ? { type: 'text', text: t } : undefined;
  }
  if (type === 'sticker') {
    const slug = resolveSticker?.(String(v.slug ?? v.name ?? '').trim());
    return slug ? { type: 'sticker', slug } : undefined;
  }
  if (type === 'image' && typeof v.path === 'string' && v.path.trim())
    return { type: 'image', path: v.path.trim() };
  return undefined;
}

function cleanMarkupText(
  raw: string,
  resolveSticker?: StickerResolver,
): { text: string; inline: Bubble[] } {
  const r = inlineMarkupBubbles(raw, resolveSticker, true);

  const texts: string[] = [];
  const inline: Bubble[] = [];
  for (const b of r) {
    if (b.type === 'text' && b.text) texts.push(b.text);
    else inline.push(b);
  }
  return { text: texts.join(' ').trim(), inline };
}

/** 清理行内协议残留，并把 [表情：…] 标记在它原本的位置转成表情 Bubble（而不是全挪到末尾）。 */
function inlineMarkupBubbles(
  raw: string,
  resolveSticker?: StickerResolver,
  flatten = false,
): Bubble[] {
  const text = stripToolMarkup(raw)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/【你在\s*[^】\n]{0,30}通过微信发出】\s*/g, '')
    .replace(/【他于\s*[^】\n]{0,30}发来】\s*/g, '');

  // 所有命中的 [表情：…] 标记都从正文剥除；解析成功的才生成表情 Bubble 占位，绝不外泄协议标记。
  const tokens: { at: number; len: number; bubble?: Bubble }[] = [];
  const tokenRe = new RegExp(
    String.raw`\{\s*"type"\s*:\s*"(sticker|image)"[^{}]*\}|[\[【]\s*(?:表情|sticker)\s*[:：]\s*([^\]】]+)[\]】]`,
    'gi',
  );
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text))) {
    let bubble: Bubble | undefined;
    if (m[1]) {
      try {
        bubble = toBubble(JSON.parse(m[0]), resolveSticker);
      } catch {
        continue; // 非法 JSON 片段不当标记处理，原样留作正文
      }
    } else {
      const slug = resolveSticker?.(String(m[2] ?? '').trim());
      if (slug) bubble = { type: 'sticker', slug };
    }
    tokens.push({ at: m.index, len: m[0].length, bubble });
  }

  if (!tokens.length) return text.trim() ? [{ type: 'text', text: text.trim() }] : [];
  if (flatten) {
    let without = '';
    let pos = 0;
    for (const t of tokens) {
      without += text.slice(pos, t.at);
      pos = t.at + t.len;
    }
    without = (without + text.slice(pos)).replace(/[ \t]{2,}/g, ' ').trim();
    const st = tokens
      .map((t) => t.bubble)
      .filter((b): b is Bubble => Boolean(b && b.type === 'sticker'));
    const imgs = tokens
      .map((t) => t.bubble)
      .filter((b): b is Bubble => Boolean(b && b.type === 'image'));
    const out: Bubble[] = [];
    if (without) out.push({ type: 'text', text: without });
    return [...out, ...st.slice(0, 1), ...imgs];
  }
  const out: Bubble[] = [];
  let pending = '';
  const pushText = () => {
    const t = pending.replace(/[ \t]{2,}/g, ' ').trim();
    pending = '';
    if (t) out.push({ type: 'text', text: t });
  };
  let cursor = 0;
  for (const tok of tokens) {
    pending += text.slice(cursor, tok.at);
    cursor = tok.at + tok.len;
    if (tok.bubble) {
      pushText();
      out.push(tok.bubble);
    }
  }
  pending += text.slice(cursor);
  pushText();
  return out;
}

/** 剥除模型偶发混进正文的工具调用伪协议（<tool_call>…</tool_call>、DSML/特殊 token）。 */
function stripToolMarkup(text: string): string {
  return text
    .replace(/<\|[^|]{0,40}\|>/g, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*$/gi, '');
}

/** 从截断的 JSON 文本片段里只捞出「完整闭合的字符串字面量」，绝不带出残壳。 */
function salvageQuotedStrings(fragment: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fragment))) {
    try {
      const s = String(JSON.parse(`"${m[1]}"`)).trim();
      if (s) out.push(s);
    } catch {
      /* 跳过转义损坏的单条 */
    }
  }
  return out;
}

function enforceReplyShape(items: Bubble[]): Bubble[] {
  const out: Bubble[] = [];
  let stickerCount = 0;
  for (const b of items) {
    if (b.type === 'text' && !b.text?.trim()) continue;
    if (b.type === 'sticker' && !b.slug) continue;
    if (b.type === 'image' && !b.path) continue;
    // 一条回复最多一个表情；同一位置连续两个相同表情去重
    if (b.type === 'sticker') {
      if (stickerCount >= 1) continue;
      stickerCount++;
      const prev = out[out.length - 1];
      if (prev?.type === 'sticker') continue;
    }
    out.push(b);
  }
  if (out.length > 6) {
    // 超 6 条时优先保住前面的文字气泡和表情，尾部非文字不硬塞成乱码标签，剩余文字合并进第 5 条。
    const head = out.slice(0, 5);
    const restText = out
      .slice(5)
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join(' ')
      .trim();
    const last = head[head.length - 1];
    if (restText) {
      if (last?.type === 'text') last.text = `${last.text}\n\n${restText}`;
      else head.push({ type: 'text', text: restText });
    }
    return head.slice(0, 6);
  }
  return out;
}

/** 说话净化漏斗：主链路是纯自然文本 + 工具调用；本层只把模型偶发套回旧 JSON 壳时的话救出来，
 *  并拦截一切半截 JSON 残片——绝不把 {"action":"speak"... 原文发给用户。
 *  表情支持正文原位 [表情：代号]，解析器只产出气泡，不产生情绪/心事状态副作用。 */
export function parseSpeech(raw: string, resolveSticker?: StickerResolver): ParsedSpeech {
  const warnings: string[] = [];
  let bubbles: Bubble[] = [];
  let working = (raw ?? '').trim();

  // 模型偶发把工具调用协议标签当正文吐出来：整块剥除，绝不能让 <tool_call> 出现在用户微信里。
  working = stripToolMarkup(working).trim();

  // 顶层 JSON 数组（[{"type":"text","text":"..."}]）同样按气泡信封拆解，不当纯文本外发。
  const tryParseBubbleArray = (text: string): Bubble[] | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return undefined;
      if (!parsed.every((x) => typeof x === 'string' || isRecord(x))) return undefined;
      const bs = parsed.flatMap((p) => {
        if (isRecord(p) && 'name' in p && 'arguments' in p) return [];
        const b = toBubble(p, resolveSticker);
        return b ? [b] : [];
      });
      return bs;
    } catch {
      return undefined;
    }
  };
  if (working.startsWith('[')) {
    const arrStripped = working
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const bs = tryParseBubbleArray(arrStripped);
    if (bs) {
      bubbles = bs;
      working = '';
      warnings.push('模型输出了 JSON 数组信封，已拆解为气泡');
    }
  }

  if (working.startsWith('{') || (working.startsWith('```') && working.includes('{'))) {
    const stripped = working
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      const first = stripped.indexOf('{');
      const last = stripped.lastIndexOf('}');
      if (first >= 0 && last > first) {
        try {
          parsed = JSON.parse(stripped.slice(first, last + 1));
        } catch {
          /* 半截 JSON 走下面打捞 */
        }
      }
    }
    if (isRecord(parsed)) {
      const obj = parsed;
      const partsRaw = Array.isArray(obj.parts)
        ? obj.parts
        : Array.isArray(obj.bubbles)
          ? obj.bubbles
          : typeof obj.reply === 'string'
            ? [obj.reply]
            : Array.isArray(obj.speak)
              ? obj.speak
              : undefined;
      if (partsRaw) {
        bubbles = partsRaw.flatMap((p) => {
          if (typeof p !== 'string') {
            const b = toBubble(p, resolveSticker);
            return b ? [b] : [];
          }
          const pieces = p
            .split(/\n\s*\n+/)
            .map((s) => s.trim())
            .filter(Boolean);
          return pieces.flatMap((s) => inlineMarkupBubbles(s, resolveSticker));
        });
        warnings.push('模型套了旧 JSON 信封，已自动拆解还原为自然气泡');
        working = '';
      } else if (typeof obj.text === 'string' || typeof obj.content === 'string') {
        const singleBubble =
          obj.type === 'image' || obj.type === 'sticker' || obj.type === 'text'
            ? toBubble(obj, resolveSticker)
            : undefined;
        if (singleBubble) {
          bubbles = [singleBubble];
          working = '';
          warnings.push('模型输出了单个气泡 JSON 对象，已拆解还原');
        } else {
          working = String(obj.text ?? obj.content);
        }
      } else if (obj.type === 'image' || obj.type === 'sticker') {
        const singleBubble = toBubble(obj, resolveSticker);
        if (singleBubble) {
          bubbles = [singleBubble];
          working = '';
          warnings.push('模型输出了单个气泡 JSON 对象，已拆解还原');
        } else {
          working = '';
        }
      } else {
        warnings.push('模型输出了不含正文的 JSON 对象，已拦截避免外发');
        working = '';
      }
    } else if (stripped.startsWith('{')) {
      const arrMatch = /"(?:parts|bubbles|speak)"\s*:\s*\[/i.exec(stripped);
      let inside = '';
      if (arrMatch) {
        const startIdx = arrMatch.index + arrMatch[0].length;
        let depth = 1;
        let endIdx = stripped.length;
        let inStr = false;
        let esc = false;
        for (let i = startIdx; i < stripped.length; i++) {
          const ch = stripped[i]!;
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') inStr = true;
          else if (ch === '[' || ch === '{') depth++;
          else if (ch === ']' || ch === '}') {
            depth--;
            if (depth <= 0) {
              endIdx = i;
              break;
            }
          }
        }
        inside = stripped.slice(startIdx, endIdx);
      }
      bubbles = inside
        ? salvageQuotedStrings(inside).flatMap((s) => inlineMarkupBubbles(s, resolveSticker))
        : [];
      warnings.push(
        bubbles.length
          ? '模型输出了半截 JSON 信封，已打捞完整短句并丢弃残余协议壳'
          : '模型输出了半截 JSON，已拦截未外发协议壳',
      );
      working = '';
    }
  }

  if (!bubbles.length && working) {
    // 只剥最外层的代码围栏：正文中间正常的 ``` 代码块保留原样，不把内容拼行毁掉。
    const unfenced = working
      .replace(/^```(?:markdown|text|json)?\s*\n/i, '')
      .replace(/\n```\s*$/i, '');
    const segments = unfenced
      .split(/\n\s*\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of segments) {
      if (seg.startsWith('{') && seg.endsWith('}')) {
        try {
          const parsed: unknown = JSON.parse(seg);
          // 段内若是被模型当文本写进来的工具调用伪 JSON（{"name":"send_photo","arguments":...}），绝不外发
          if (
            isRecord(parsed) &&
            'name' in parsed &&
            ('arguments' in parsed || 'parameters' in parsed)
          ) {
            warnings.push('段内疑似工具调用 JSON，已拦截');
            continue;
          }
          const b = toBubble(parsed, resolveSticker);
          if (b) bubbles.push(b);
          else if (!isRecord(parsed) || !('type' in parsed)) {
            if (isRecord(parsed)) {
              warnings.push('段内 JSON 非说话气泡，已拦截');
            } else {
              bubbles.push({ type: 'text', text: seg });
            }
          }
          continue;
        } catch {
          /* 普通花括号文本，照常当文字 */
        }
      }
      bubbles.push(...inlineMarkupBubbles(seg, resolveSticker));
    }
  }

  return { bubbles: enforceReplyShape(bubbles), warnings };
}
