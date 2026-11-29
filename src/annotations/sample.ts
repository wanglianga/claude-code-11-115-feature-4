/**
 * 教学样例：10 条注的包、每注恰 100 字节，用于对账逐注/整包的传输统计。
 *
 * 关键数字（题面要求）：
 *  - 每注 100 字节 ⇒ 单注传输 ⌈100/100⌉ = 1ms + 启动 30ms = 31ms；
 *  - 闭包需 4 条 ⇒ 逐注 4×31 = 124ms，内容 400 字节，控制 4 次；
 *  - 整包 10 条 ⇒ 内容 1000 字节，传输 ⌈1000/100⌉ = 10ms + 启动 30ms = 40ms，控制 11 次。
 * 改成闭包只需 1 条 ⇒ 逐注 31ms/100B，整包 40ms/1000B：等待少一次但无关字节多 900。
 */

import type { CatalogEntry, SourceCatalog } from './types';
import { sha256Hex, utf8Encode } from './sha256';

export const SAMPLE_SOURCE_ID = 'local-notes-demo';
export const SAMPLE_VERSION = '2026-11-a';
export const SAMPLE_VERSION_B = '2026-11-b';
export const SAMPLE_BOOK_EDITION = 'v1';
export const PACKAGE_ID = 'pkg-a';
export const NOTE_BYTES = 100;

/** 把文本填充到恰好 n 个 UTF-8 字节（用 '.' 补在末尾） */
export function padUtf8ToBytes(text: string, n: number): string {
  let s = text;
  let len = utf8Encode(s).length;
  if (len > n) throw new Error(`文本已超过 ${n} 字节：${len}`);
  while (len < n) {
    s += '.';
    len += 1;
  }
  return s;
}

/** 样例正文：n1←n2←n3←n4 链；n4→n1 构成环；n5..n10 无引用（包内冗余） */
function rawTexts(): Record<string, string> {
  return {
    n1: '注一：正文从段 4 起引。参见[[n2]]。',
    n2: '注二：沿注一追读。进一步见[[n3]]。',
    n3: '注三：接近源头。再读[[n4]]。',
    n4: '注四：此处回头[[n1]]，是环；不是缺失。',
    n5: '注五：岔路，正文已终。',
    n6: '注六：包内但本闭包用不到。',
    n7: '注七：包内但本闭包用不到。',
    n8: '注八：包内但本闭包用不到。',
    n9: '注九：包内但本闭包用不到。',
    n10: '注十：包内但本闭包用不到。',
  };
}

export interface SampleWorld {
  catalog: SourceCatalog;
  contentBySha: Map<string, string>;
  /** 注号 → 摘要 */
  shaOf: Map<string, string>;
}

function refsOf(text: string): string[] {
  const out: string[] = [];
  const re = /\[\[([^\]\s]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

export function buildSampleWorld(version = SAMPLE_VERSION, bookEdition = SAMPLE_BOOK_EDITION): SampleWorld {
  const raw = rawTexts();
  const catalog: SourceCatalog = { sourceId: SAMPLE_SOURCE_ID, version, bookEdition, entries: [] };
  const contentBySha = new Map<string, string>();
  const shaOf = new Map<string, string>();

  for (const id of Object.keys(raw)) {
    // B 版把注三的“接近”改成“临近”：摘要随之变化（用于“源换版”）
    let text = raw[id];
    if (version === SAMPLE_VERSION_B && id === 'n3') {
      text = text.replace('接近', '临近');
    }
    const padded = padUtf8ToBytes(text, NOTE_BYTES);
    if (utf8Encode(padded).length !== NOTE_BYTES) throw new Error(`样例 ${id} 非 ${NOTE_BYTES} 字节`);
    const sha = sha256Hex(utf8Encode(padded));
    const entry: CatalogEntry = {
      noteId: id,
      sha256: sha,
      byteLength: NOTE_BYTES,
      refs: refsOf(padded),
      packageId: PACKAGE_ID,
    };
    catalog.entries.push(entry);
    contentBySha.set(sha, padded);
    shaOf.set(id, sha);
  }

  return { catalog, contentBySha, shaOf };
}

/** 内容失效注入：返回一条正文被替换、但长度不变的“坏包成员”文本 */
export function corruptTextKeepingLength(text: string): string {
  // 替换首个汉字为另一个汉字（UTF-8 均 3 字节），长度不变、摘要必变
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= '一' && ch <= '鿿') {
      return (ch === '注' ? '记' : '注') + text.slice(i + 1);
    }
  }
  // 全是 ASCII：替换首个字符
  return (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
}
