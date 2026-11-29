/**
 * 递归引用闭包：从一章正文直接引用的注号出发，沿注释内部引用扩展。
 *
 * 规则：
 *  - 以内容摘要为身份去重：循环只取每个内容一次（不同注号共用同一摘要也只取一次）；
 *  - 缺目录项必须沿引用链列出（章 → … → 缺失注号），不能把环当作缺失；
 *  - 环不是缺失：遇到已在闭包中的内容就停，不报错、不重复下载；
 *  - 只按（注号, 摘要）精确查找，绝不用“同名新注”替换指定摘要。
 */

import { findEntryByIdAndSha } from './catalog';
import type {
  CatalogEntry,
  ChapterNoteManifest,
  ClosureNode,
  ClosureResult,
  MissingRef,
  NoteId,
  Sha256,
  SourceCatalog,
} from './types';

export interface ClosureOptions {
  catalog: SourceCatalog;
  /** 本章直接引用的注号（来自图书清单） */
  noteIds: NoteId[];
  /**
   * 已指定摘要时（比如重试固定了原目录），按注号+摘要精确匹配；
   * 未指定时按注号在当前目录中取，并记录实际采用的那条摘要。
   */
  pinned?: Map<NoteId, Sha256>;
}

/**
 * 计算闭包。广度优先，`chain` 为首次发现路径。
 * 同一内容（同摘要）无论被几个注号引用，nodes 中只出现一次。
 */
export function computeClosure(opts: ClosureOptions): ClosureResult {
  const { catalog, noteIds, pinned } = opts;
  const nodes: ClosureNode[] = [];
  const missing: MissingRef[] = [];
  const visitedIds: NoteId[] = [];
  /** 已入闭包的摘要 */
  const seenSha = new Set<Sha256>();
  /** 已处理过的（注号,摘要）对，避免同一引用重复入队 */
  const seenPair = new Set<string>();

  type Task = { noteId: NoteId; chain: NoteId[]; sha?: Sha256 };
  const queue: Task[] = [];
  for (const id of noteIds) {
    const pin = pinned?.get(id);
    queue.push({ noteId: id, chain: [id], sha: pin });
  }

  while (queue.length > 0) {
    const task = queue.shift()!;
    visitedIds.push(task.noteId);

    let entry: CatalogEntry | undefined;
    if (task.sha) {
      // 指定摘要：绝不用同名新注替换
      entry = findEntryByIdAndSha(catalog, task.noteId, task.sha);
    } else {
      entry = catalog.entries.find((e) => e.noteId === task.noteId);
    }

    if (!entry) {
      const last = {
        noteId: task.noteId,
        chain: task.chain,
      };
      // 同一条缺失链只记一次
      if (!missing.some((m) => m.noteId === last.noteId && m.chain.join('>') === last.chain.join('>'))) {
        missing.push(last);
      }
      continue;
    }

    const pair = `${task.noteId}@${entry.sha256}`;
    if (seenPair.has(pair)) continue;
    seenPair.add(pair);

    if (!seenSha.has(entry.sha256)) {
      seenSha.add(entry.sha256);
      nodes.push({
        sha256: entry.sha256,
        entry,
        noteIds: [entry.noteId],
        chain: task.chain,
      });
    } else {
      // 同一内容已在闭包中：记下别名注号，不重复取内容
      const n = nodes.find((x) => x.sha256 === entry.sha256)!;
      if (!n.noteIds.includes(entry.noteId)) n.noteIds.push(entry.noteId);
      // 其余引用链也要继续展开（引用清单可能因注号不同而不同；但同摘要正文引用相同）
    }

    // 继续展开本条正文的内部引用（重复摘要的引用也走一遍，但会因摘要去重而不再入 nodes）
    for (const refId of entry.refs) {
      const pin = pinned?.get(refId);
      const refEntry = pin
        ? findEntryByIdAndSha(catalog, refId, pin)
        : catalog.entries.find((e) => e.noteId === refId);
      if (!refEntry) {
        const chain = [...task.chain, refId];
        if (!missing.some((m) => m.noteId === refId && m.chain.join('>') === chain.join('>'))) {
          missing.push({ noteId: refId, chain });
        }
        continue;
      }
      // 环：若引用回到已在本次路径上的注号，仅继续（摘要去重自会停止），并保留链信息
      queue.push({ noteId: refId, chain: [...task.chain, refId], sha: pin });
    }
  }

  return { nodes, missing, visitedIds };
}

/** 便捷：从图书清单条目求闭包 */
export function closureForChapter(
  catalog: SourceCatalog,
  manifest: ChapterNoteManifest,
  pinned?: Map<NoteId, Sha256>,
): ClosureResult {
  return computeClosure({ catalog, noteIds: manifest.noteIds, pinned });
}

/** 闭包需要的去重字节数（终态实际保留的原始字节） */
export function closureBytes(result: ClosureResult): number {
  return result.nodes.reduce((sum, n) => sum + n.entry.byteLength, 0);
}

/** 闭包涉及的包名集合 */
export function closurePackages(result: ClosureResult): string[] {
  return [...new Set(result.nodes.map((n) => n.entry.packageId))];
}

/** 每个包需要哪些摘要（整包策略下用于计算“下载了但用不到的字节”） */
export function closureByPackage(result: ClosureResult): Map<string, Set<Sha256>> {
  const m = new Map<string, Set<Sha256>>();
  for (const n of result.nodes) {
    let set = m.get(n.entry.packageId);
    if (!set) {
      set = new Set();
      m.set(n.entry.packageId, set);
    }
    set.add(n.sha256);
  }
  return m;
}
