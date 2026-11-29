/**
 * 离线准备器：为一章求出闭包、按策略获取并校验内容，最后原子登记就绪章节。
 *
 * 不变式：
 *  - 一次准备固定目录（来源版本）与书版；不混装新旧摘要；
 *  - 全部闭包内容验证通过并原子登记章节清单后，才标“离线就绪”；
 *  - 断流/取消/校验失败保留已验证内容供重试，但未完成章节不显示就绪；
 *  - 配额按最终保留的去重注释原始字节计；未采用的整包成员不进配额，
 *    但暂存区峰值另列，不隐瞒整包额外占用。
 */

import * as db from '../db/database';
import { findEntryByIdAndSha, verifyNoteBytes } from './catalog';
import { closureBytes, computeClosure } from './closure';
import { planFetch, type FetchPlan } from './planner';
import { STARTUP_MS, type AnnotationSimulator, type SimulatorFaults } from './simulator';
import type {
  CapacityBlock,
  CatalogEntry,
  ClosureResult,
  FailureItem,
  FetchStrategy,
  NoteId,
  PrepareOutcome,
  ReadyChapterRecord,
  RequestRecord,
  Sha256,
  SourceCatalog,
  StagingPeak,
  TransferStats,
} from './types';

export interface PrepareRequest {
  bookId: string;
  bookEdition: string;
  chapterPara: number;
  chapterTitle: string;
  /** 本章正文直接引用的注号 */
  noteIds: NoteId[];
  catalog: SourceCatalog;
  strategy: FetchStrategy;
  /** 容量上限（原始字节） */
  capacityBytes: number;
  simulator: AnnotationSimulator;
  /** 单次请求注入故障（按请求序号） */
  faultsFor?: (index: number, req: { kind: 'single' | 'package'; packageId?: string; noteId?: NoteId }) => SimulatorFaults | undefined;
  signal?: AbortSignal;
  /** 进度回调 */
  onProgress?: (ev: PrepareProgress) => void;
  /**
   * 已登记过就绪时，是否“另开准备”替换。默认 true（显式另一版本）。
   * 若本次目录版本与已有记录不同，replace 时原子替换，不混装新旧摘要。
   */
  replaceExisting?: boolean;
}

export interface PrepareProgress {
  phase: 'closure' | 'fetch' | 'verify' | 'commit' | 'done' | 'failed' | 'cancelled' | 'capacity';
  requestIndex: number;
  requestTotal: number;
  request?: RequestRecord;
  message?: string;
}

export interface PrepareDeps {
  commitReadyChapter: typeof db.commitReadyChapter;
  saveNote: typeof db.saveNote;
  listNotes: typeof db.listNotes;
  listReadyChapters: typeof db.listReadyChapters;
  deleteNotes: typeof db.deleteNotes;
  getReadyChapter?: typeof db.getReadyChapter;
  replaceReadyChapter?: typeof db.replaceReadyChapter;
}

const defaultDeps: PrepareDeps = {
  commitReadyChapter: db.commitReadyChapter,
  saveNote: db.saveNote,
  listNotes: db.listNotes,
  listReadyChapters: db.listReadyChapters,
  deleteNotes: db.deleteNotes,
  getReadyChapter: db.getReadyChapter,
  replaceReadyChapter: db.replaceReadyChapter,
};

export const preparedChapterKey = (bookId: string, bookEdition: string, chapterPara: number) =>
  `${bookId}|${bookEdition}|${chapterPara}`;

/**
 * 执行一次准备。返回结果摘要，同时把成功的章节写入数据库。
 * 失败时保留已校验的缓存内容（已写入的 noteCache 不回滚），但本章不登记。
 */
export async function prepareChapter(
  req: PrepareRequest,
  deps: PrepareDeps = defaultDeps,
): Promise<PrepareOutcome> {
  const { catalog, simulator, strategy } = req;
  const report = (ev: PrepareProgress) => req.onProgress?.(ev);

  report({ phase: 'closure', requestIndex: 0, requestTotal: 0 });

  const closure: ClosureResult = computeClosure({ catalog, noteIds: req.noteIds });
  const neededBytes = closureBytes(closure);
  const plan: FetchPlan = planFetch(catalog, closure, strategy);

  const requests: RequestRecord[] = [];
  const failures: FailureItem[] = [];
  const stagingPeaks: StagingPeak[] = [];
  let retainedBytes = 0;
  let usedBefore = await currentQuotaUsed(deps);

  // 容量预检（按最终保留的去重字节；仅统计尚未在缓存中的新增）
  const cached = new Map((await deps.listNotes()).map((n) => [n.sha256, n.byteLength] as const));
  const newBytes = closure.nodes.reduce((s, n) => s + (cached.has(n.sha256) ? 0 : n.entry.byteLength), 0);
  if (usedBefore + newBytes > req.capacityBytes) {
    const capacity = await buildCapacityBlock(req, closure, usedBefore, newBytes);
    report({
      phase: 'capacity',
      requestIndex: 0,
      requestTotal: plan.requests.length,
      message: `容量不足：需新增 ${newBytes} 字节，已用 ${usedBefore}，上限 ${req.capacityBytes}`,
    });
    return {
      status: 'capacity',
      chapterPara: req.chapterPara,
      strategy,
      catalogVersion: catalog.version,
      requests,
      stats: plan.expected,
      failures,
      retainedBytes: 0,
      stagingPeaks,
      capacity,
    };
  }

  // 缺目录项：直接失败并给出引用链，不发起请求，也不把环当缺失
  if (closure.missing.length > 0) {
    failures.push(
      ...closure.missing.map((m) => ({ noteId: m.noteId, reason: '目录缺项', chain: m.chain })),
    );
  }

  /** 已验证并写入缓存的内容 */
  const verified = new Map<Sha256, { text: string; refs: NoteId[]; byteLength: number }>();

  let aborted = false;
  for (let i = 0; i < plan.requests.length; i++) {
    const pr = plan.requests[i];
    if (req.signal?.aborted) {
      aborted = true;
      break;
    }
    const faults = req.faultsFor?.(i, { kind: pr.kind, packageId: pr.packageId, noteId: pr.noteId });
    const startClock = 0;
    const resp = await simulator.request({
      kind: pr.kind,
      noteId: pr.noteId,
      sha256: pr.sha256,
      packageId: pr.packageId,
      signal: req.signal,
      faults,
    });

    const record: RequestRecord = {
      kind: pr.kind,
      target: pr.kind === 'single' ? pr.sha256 ?? '' : pr.packageId ?? '',
      startMs: startClock,
      endMs: startClock + resp.clockMs,
      startupMs: resp.startupMs,
      deliveryMs: resp.deliveryMs,
      controlFrames: resp.controlFrames,
      contentBytes: resp.contentBytes,
      ok: resp.ok && !resp.cancelled,
      error: resp.error,
    };
    requests.push(record);

    if (resp.cancelled) {
      aborted = true;
      report({ phase: 'cancelled', requestIndex: i, requestTotal: plan.requests.length, request: record });
      break;
    }

    // 暂存区峰值：整包请求时，暂存里包含本策略用不到的成员
    if (pr.kind === 'package') {
      const neededSet = new Set(pr.neededShas);
      const unusedInPkg = pr.declaredBytes - [...neededSet].reduce((s, sha) => s + byteLenOf(catalog, sha), 0);
      stagingPeaks.push({
        peakBytes: resp.declaredBytes,
        packageBytes: pr.declaredBytes,
        packageId: pr.packageId ?? '',
        unusedBytes: Math.max(0, unusedInPkg),
      });
    }

    if (!resp.ok) {
      failures.push({
        packageId: pr.packageId,
        noteId: pr.noteId,
        reason: resp.error ?? '请求失败',
        chain: chainForPlanEntry(closure, pr),
      });
      report({ phase: 'failed', requestIndex: i, requestTotal: plan.requests.length, request: record, message: resp.error ?? undefined });
      // 已完整送达的成员仍校验并保留
      await verifyDelivered(resp.delivered, catalog, verified, deps, failures, closure, pr);
      continue;
    }

    report({ phase: 'verify', requestIndex: i, requestTotal: plan.requests.length, request: record });
    await verifyDelivered(resp.delivered, catalog, verified, deps, failures, closure, pr);
  }

  const stats = statsFromRequests(requests, neededBytes);
  // 保留字节只算“已验证并写入缓存”的闭包内容（未采用的整包成员不写入，也不进配额）
  retainedBytes = [...verified.values()].reduce((sum, v) => sum + v.byteLength, 0);

  // 判定是否齐全：闭包每一条内容都必须已验证；请求成功不算齐全
  const allVerified = closure.nodes.every((n) => verified.has(n.sha256));
  const hasMissing = closure.missing.length > 0;
  const failed = aborted || !allVerified || hasMissing || failures.length > 0;

  if (failed) {
    const status = aborted ? 'cancelled' : 'failed';
    report({
      phase: status,
      requestIndex: requests.length,
      requestTotal: plan.requests.length,
      message: hasMissing
        ? `目录缺 ${closure.missing.length} 项，未登记就绪`
        : !allVerified
          ? '闭包内容未全部验证通过，未登记就绪'
          : '已取消',
    });
    return {
      status,
      chapterPara: req.chapterPara,
      strategy,
      catalogVersion: catalog.version,
      requests,
      stats,
      failures,
      retainedBytes,
      stagingPeaks,
    };
  }

  // 原子登记
  report({ phase: 'commit', requestIndex: requests.length, requestTotal: plan.requests.length });
  const key = preparedChapterKey(req.bookId, req.bookEdition, req.chapterPara);
  const shas = closure.nodes.map((n) => n.sha256);
  const record: ReadyChapterRecord = {
    key,
    bookId: req.bookId,
    bookEdition: req.bookEdition,
    chapterPara: req.chapterPara,
    chapterTitle: req.chapterTitle,
    catalogVersion: catalog.version,
    catalog,
    noteIds: req.noteIds,
    shas,
    strategy,
    stats,
    preparedAt: Date.now(),
    stagingPeaks: stagingPeaks.length > 0 ? stagingPeaks : undefined,
  };
  try {
    const existing = deps.getReadyChapter ? await deps.getReadyChapter(key) : undefined;
    if (existing && deps.replaceReadyChapter && req.replaceExisting !== false) {
      // 来源换版“另开准备”：原子替换；旧摘要只有不再被别人引用时才计数掉
      const { droppedShas } = await deps.replaceReadyChapter(record, shas);
      // 清理不再被任何章节引用的旧内容（同一事务已将其计数降为 0）
      if (droppedShas.length > 0) await deps.deleteNotes(droppedShas);
    } else {
      await deps.commitReadyChapter(record, shas);
    }
  } catch (e) {
    failures.push({ reason: `登记失败：${e instanceof Error ? e.message : String(e)}`, chain: [] });
    return {
      status: 'failed',
      chapterPara: req.chapterPara,
      strategy,
      catalogVersion: catalog.version,
      requests,
      stats,
      failures,
      retainedBytes,
      stagingPeaks,
    };
  }

  report({ phase: 'done', requestIndex: requests.length, requestTotal: plan.requests.length });
  return {
    status: 'ready',
    chapterPara: req.chapterPara,
    strategy,
    catalogVersion: catalog.version,
    requests,
    stats,
    failures,
    retainedBytes,
    stagingPeaks,
  };
}

function byteLenOf(catalog: SourceCatalog, sha: Sha256): number {
  const e = catalog.entries.find((x) => x.sha256 === sha);
  return e ? e.byteLength : 0;
}

function chainForPlanEntry(closure: ClosureResult, pr: { sha256?: Sha256; packageId?: string; noteId?: NoteId }): NoteId[] {
  if (pr.noteId) {
    const n = closure.nodes.find((x) => x.noteIds.includes(pr.noteId!));
    return n?.chain ?? [pr.noteId];
  }
  if (pr.sha256) {
    const n = closure.nodes.find((x) => x.sha256 === pr.sha256);
    return n?.chain ?? [];
  }
  if (pr.packageId) {
    const n = closure.nodes.find((x) => x.entry.packageId === pr.packageId);
    return n?.chain ?? [];
  }
  return [];
}

/** 校验一批送达成员：长度 + 摘要 + 引用清单；只接受闭包需要的成员 */
async function verifyDelivered(
  delivered: Array<{ sha256: Sha256; bytes: Uint8Array; complete: boolean }>,
  catalog: SourceCatalog,
  verified: Map<Sha256, { text: string; refs: NoteId[]; byteLength: number }>,
  deps: PrepareDeps,
  failures: FailureItem[],
  closure: ClosureResult,
  pr: { kind: 'single' | 'package'; packageId?: string; noteId?: NoteId },
): Promise<void> {
  for (const d of delivered) {
    if (verified.has(d.sha256)) continue;
    const node = closure.nodes.find((n) => n.sha256 === d.sha256);
    if (!node) {
      // 整包中用不到的成员：必须下载并校验（校验失败即整包不可信），但永不入配额
      const entry = catalog.entries.find((e) => e.sha256 === d.sha256);
      if (!entry) continue;
      if (!d.complete) {
        failures.push({
          noteId: entry.noteId,
          packageId: pr.packageId,
          reason: `包内成员 ${entry.noteId} 断流：${d.bytes.length}/${entry.byteLength} 字节`,
          chain: [],
        });
        continue;
      }
      const v = verifyNoteBytes(entry, d.bytes);
      if (!v.ok) {
        failures.push({
          noteId: entry.noteId,
          packageId: pr.packageId,
          reason: `包内用不到的成员校验失败（${v.code}）：${v.reason}`,
          chain: [],
        });
      }
      continue;
    }
    const entry = findEntryByIdAndSha(catalog, node.entry.noteId, d.sha256) ?? node.entry;
    if (!d.complete) {
      failures.push({
        noteId: node.entry.noteId,
        packageId: pr.packageId,
        reason: `断流：${node.entry.noteId} 只收到 ${d.bytes.length}/${entry.byteLength} 字节`,
        chain: node.chain,
      });
      continue;
    }
    const v = verifyNoteBytes(entry, d.bytes);
    if (!v.ok) {
      failures.push({
        noteId: node.entry.noteId,
        packageId: pr.packageId,
        reason: `校验失败（${v.code}）：${v.reason}`,
        chain: node.chain,
      });
      continue;
    }
    const stored = {
      sha256: d.sha256,
      byteLength: d.bytes.length,
      bytes: toArrayBuffer(d.bytes),
      text: v.text,
      refs: v.refs,
      noteIds: node.noteIds,
      catalogVersions: [catalog.version],
      addedAt: Date.now(),
    };
    // 已有同摘要则合并别名注号
    const existing = await db.getNote(d.sha256);
    if (existing) {
      stored.noteIds = [...new Set([...existing.noteIds, ...node.noteIds])];
      stored.catalogVersions = [...new Set([...existing.catalogVersions, catalog.version])];
    }
    await deps.saveNote(stored);
    verified.set(d.sha256, { text: v.text, refs: v.refs, byteLength: d.bytes.length });
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function statsFromRequests(requests: RequestRecord[], neededBytes: number): TransferStats {
  let contentBytes = 0;
  let controlFrames = 0;
  let startupMs = 0;
  let deliveryMs = 0;
  for (const r of requests) {
    contentBytes += r.contentBytes;
    controlFrames += r.controlFrames;
    startupMs += r.startupMs;
    deliveryMs += r.deliveryMs;
  }
  return {
    requests: requests.length,
    controlFrames,
    contentBytes,
    neededBytes,
    unusedBytes: Math.max(0, contentBytes - neededBytes),
    startupMs,
    deliveryMs,
    clockMs: startupMs + deliveryMs,
  };
}

/** 当前离线配额占用：最终保留的去重注释原始字节 */
export async function currentQuotaUsed(deps: PrepareDeps = defaultDeps): Promise<number> {
  const notes = await deps.listNotes();
  return notes.reduce((s, n) => s + n.byteLength, 0);
}

/** 容量不足时的说明块：所需空间 + 可移除章节（不破坏已有可读章节，先展示） */
async function buildCapacityBlock(
  req: PrepareRequest,
  closure: ClosureResult,
  usedBytes: number,
  neededNewBytes: number,
): Promise<CapacityBlock> {
  const ready = await db.listReadyChapters(req.bookId);
  const closureShas = new Set(closure.nodes.map((n) => n.sha256));
  const removable: CapacityBlock['removable'] = [];
  for (const r of ready) {
    if (r.bookEdition !== req.bookEdition) continue;
    // 释放字节 = 该章独有、且不被本次闭包需要的那些摘要
    const usedByOthers = new Set<string>();
    for (const other of ready) {
      if (other.key === r.key) continue;
      for (const sha of other.shas) usedByOthers.add(sha);
    }
    let freed = 0;
    for (const sha of new Set(r.shas)) {
      if (usedByOthers.has(sha)) continue;
      if (closureShas.has(sha)) continue;
      const note = await db.getNote(sha);
      freed += note?.byteLength ?? 0;
    }
    if (freed > 0) removable.push({ chapterPara: r.chapterPara, title: r.chapterTitle, freedBytes: freed });
  }
  removable.sort((a, b) => b.freedBytes - a.freedBytes);
  return {
    neededBytes: neededNewBytes,
    usedBytes,
    capacityBytes: req.capacityBytes,
    shortfallBytes: usedBytes + neededNewBytes - req.capacityBytes,
    removable,
  };
}

/** 删除一章：只释放它的引用计数，仍被别章需要的注释不清走 */
export async function removeChapter(
  bookId: string,
  bookEdition: string,
  chapterPara: number,
): Promise<{ freedBytes: number; freedShas: string[] }> {
  const key = preparedChapterKey(bookId, bookEdition, chapterPara);
  const { freedShas } = await db.removeReadyChapter(key);
  let freedBytes = 0;
  for (const sha of freedShas) {
    const note = await db.getNote(sha);
    freedBytes += note?.byteLength ?? 0;
  }
  if (freedShas.length > 0) await db.deleteNotes(freedShas);
  return { freedBytes, freedShas };
}

/** 供 UI 显示：当前缓存概况 */
export async function cacheOverview(): Promise<{
  totalBytes: number;
  noteCount: number;
  chapters: ReadyChapterRecord[];
  peakStagingBytes: number;
}> {
  const notes = await db.listNotes();
  const totalBytes = notes.reduce((s, n) => s + n.byteLength, 0);
  const chapters = await db.listReadyChapters();
  let peak = 0;
  for (const c of chapters) {
    for (const p of c.stagingPeaks ?? []) peak = Math.max(peak, p.peakBytes);
  }
  return { totalBytes, noteCount: notes.length, chapters, peakStagingBytes: peak };
}

export { STARTUP_MS };
export type { CatalogEntry };
