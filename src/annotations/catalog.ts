/**
 * 注释目录：按「注号 + 摘要」查找，声明字节长度 / 引用清单 / 所属包。
 * 目录是获取与校验的依据，但不是内容的可信来源：取回字节后仍须实测长度、
 * 重算摘要、解析正文，三者与目录一致才算齐全。
 */

import type {
  CatalogEntry,
  NoteId,
  ParsedNote,
  Sha256,
  SourceCatalog,
} from './types';
import { sha256Hex, utf8Decode, utf8Encode } from './sha256';

/** 注号唯一化：同一注号在不同来源版本中可能指向不同摘要，故键含版本 */
export function entryKey(noteId: NoteId, sha256: Sha256): string {
  return `${noteId}@${sha256}`;
}

export function findEntryByIdAndSha(
  catalog: SourceCatalog,
  noteId: NoteId,
  sha256: Sha256,
): CatalogEntry | undefined {
  return catalog.entries.find((e) => e.noteId === noteId && e.sha256 === sha256);
}

/** 仅按注号找（会因来源换版而指向新摘要；不能拿它替换指定摘要） */
export function findEntryById(catalog: SourceCatalog, noteId: NoteId): CatalogEntry | undefined {
  return catalog.entries.find((e) => e.noteId === noteId);
}

export function entriesBySha(catalog: SourceCatalog, sha256: Sha256): CatalogEntry[] {
  return catalog.entries.filter((e) => e.sha256 === sha256);
}

export function packageMembers(catalog: SourceCatalog, packageId: string): CatalogEntry[] {
  return catalog.entries.filter((e) => e.packageId === packageId);
}

export function packageOf(catalog: SourceCatalog, sha256: Sha256): string | null {
  const e = catalog.entries.find((x) => x.sha256 === sha256);
  return e ? e.packageId : null;
}

export function entryByteLength(catalog: SourceCatalog, sha256: Sha256): number {
  const e = catalog.entries.find((x) => x.sha256 === sha256);
  return e ? e.byteLength : 0;
}

/**
 * 解析注释正文，取出内部引用。
 *
 * 正文格式（教学用，无外部依赖）：`[[n2]]` 表示对注号 n2 的引用。
 * 返回的引用顺序与正文出现顺序一致；不在这里判断引用是否在目录中。
 */
export function parseNoteBytes(bytes: Uint8Array): ParsedNote {
  const text = utf8Decode(bytes);
  const refs: NoteId[] = [];
  const re = /\[\[([^\]\s]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) refs.push(m[1]);
  return { text, refs };
}

/**
 * 校验一条取回的注释原始字节是否与目录声明一致：
 *  1. 实际字节长度 = 目录声明长度；
 *  2. 重算 SHA-256 = 目录摘要；
 *  3. 解析出的引用清单 = 目录声明引用清单。
 * 不信包名，也不因“请求成功”就认齐全。
 */
export type VerifyResult =
  | { ok: true; text: string; refs: NoteId[] }
  | { ok: false; code: 'length' | 'hash' | 'refs'; reason: string };

export function verifyNoteBytes(entry: CatalogEntry, bytes: Uint8Array): VerifyResult {
  if (bytes.length !== entry.byteLength) {
    return {
      ok: false,
      code: 'length',
      reason: `实际 ${bytes.length} 字节，目录声明 ${entry.byteLength} 字节`,
    };
  }
  const actual = sha256Hex(bytes);
  if (actual !== entry.sha256) {
    return {
      ok: false,
      code: 'hash',
      reason: `摘要不符：实际 ${actual.slice(0, 16)}…，目录 ${entry.sha256.slice(0, 16)}…`,
    };
  }
  const parsed = parseNoteBytes(bytes);
  if (parsed.refs.join(',') !== entry.refs.join(',')) {
    return {
      ok: false,
      code: 'refs',
      reason: `引用清单不符：正文解析 ${parsed.refs.join(',') || '（无）'}，目录声明 ${
        entry.refs.join(',') || '（无）'
      }`,
    };
  }
  return { ok: true, text: parsed.text, refs: parsed.refs };
}

/**
 * 规范化来源版本：换版后同一注号可能指向新摘要。
 * 本应用显式区分“沿原版继续”（用旧目录）与“另开准备”（用新目录），不混装。
 */
export function catalogDigest(catalog: SourceCatalog): string {
  const parts = [
    `source=${catalog.sourceId}`,
    `version=${catalog.version}`,
    `edition=${catalog.bookEdition}`,
    ...catalog.entries
      .map((e) => `${e.noteId}|${e.sha256}|${e.byteLength}|${e.refs.join('>')}|${e.packageId}`)
      .sort(),
  ];
  return sha256Hex(utf8Encode(parts.join('\n')));
}

/** 目录内条目按注号排序（UI 稳定显示用） */
export function sortedEntries(catalog: SourceCatalog): CatalogEntry[] {
  return [...catalog.entries].sort((a, b) => a.noteId.localeCompare(b.noteId, undefined, { numeric: true }));
}


/** 目录声明了引用，但正文实际没有引到某注号时，用于指出“缺引用” */
export function refsDiff(declared: NoteId[], parsed: NoteId[]): { extra: NoteId[]; missing: NoteId[] } {
  const d = new Set(declared);
  const p = new Set(parsed);
  return {
    extra: parsed.filter((x) => !d.has(x)),
    missing: declared.filter((x) => !p.has(x)),
  };
}
