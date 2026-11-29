/**
 * 获取计划：把闭包翻译成一组串行请求。
 *
 * 两条路：
 *  - 逐注：每条闭包内容一次请求，少取无关内容，但每次都有 30ms 启动等待；
 *  - 整包：按目录声明的成员请求整组包，请求数少，但必须下载并校验可能用不到的成员。
 * 两路都校验实际字节长度、摘要及解析出的引用清单。
 */

import { closureByPackage } from './closure';
import { entriesBySha, packageMembers } from './catalog';
import { deliveryMsFor, STARTUP_MS } from './simulator';
import type {
  CatalogEntry,
  ClosureResult,
  FetchStrategy,
  NoteId,
  Sha256,
  SourceCatalog,
  TransferStats,
} from './types';

export interface PlannedRequest {
  kind: 'single' | 'package';
  noteId?: NoteId;
  sha256?: Sha256;
  packageId?: string;
  /** 本请求下载的全部内容字节（目录口径） */
  declaredBytes: number;
  /** 本请求中闭包实际需要的摘要 */
  neededShas: Sha256[];
  controlFrames: number;
}

export interface FetchPlan {
  strategy: FetchStrategy;
  catalog: SourceCatalog;
  requests: PlannedRequest[];
  /** 无论哪路策略，闭包最终需要的去重字节 */
  neededBytes: number;
  expected: TransferStats;
}

function singleRequest(entry: CatalogEntry): PlannedRequest {
  return {
    kind: 'single',
    noteId: entry.noteId,
    sha256: entry.sha256,
    declaredBytes: entry.byteLength,
    neededShas: [entry.sha256],
    controlFrames: 1,
  };
}

function packageRequest(catalog: SourceCatalog, packageId: string, needed: Set<Sha256>): PlannedRequest {
  const members = packageMembers(catalog, packageId);
  return {
    kind: 'package',
    packageId,
    declaredBytes: members.reduce((s, m) => s + m.byteLength, 0),
    neededShas: [...needed],
    controlFrames: 1 + members.length,
  };
}

/**
 * 生成计划。闭包中每个摘要对应请求一次；同一内容被不同注号引用时只取一次。
 * 整包策略按包分组，每包一次请求。
 */
export function planFetch(
  catalog: SourceCatalog,
  closure: ClosureResult,
  strategy: FetchStrategy,
): FetchPlan {
  const neededBytes = closure.nodes.reduce((s, n) => s + n.entry.byteLength, 0);
  const requests: PlannedRequest[] = [];

  if (strategy === 'single') {
    for (const node of closure.nodes) {
      // 用摘要定位目录项；同一摘要的别名注号不再重复请求
      const entry = catalog.entries.find((e) => e.sha256 === node.sha256);
      if (entry) requests.push(singleRequest(entry));
    }
  } else {
    const byPkg = closureByPackage(closure);
    for (const [pkg, shas] of byPkg) requests.push(packageRequest(catalog, pkg, shas));
  }

  return { strategy, catalog, requests, neededBytes, expected: expectedStats(requests, neededBytes) };
}

/** 按请求序列求预期统计（单通道串行：启动等待可累加） */
export function expectedStats(requests: PlannedRequest[], neededBytes: number): TransferStats {
  let contentBytes = 0;
  let controlFrames = 0;
  let startupMs = 0;
  let deliveryMs = 0;
  for (const r of requests) {
    contentBytes += r.declaredBytes;
    controlFrames += r.controlFrames;
    startupMs += STARTUP_MS;
    deliveryMs += deliveryMsFor(r.declaredBytes);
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

/** 诊断：闭包需要的摘要是否都在目录中（缺项另由 closure.missing 说明） */
export function closureEntriesComplete(catalog: SourceCatalog, closure: ClosureResult): boolean {
  return closure.missing.length === 0 && closure.nodes.every((n) => entriesBySha(catalog, n.sha256).length > 0);
}
