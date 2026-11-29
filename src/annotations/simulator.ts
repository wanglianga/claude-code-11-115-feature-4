/**
 * 本地注释源模拟器：不接真实网站。
 *
 * 传输模型（单通道、请求串行）：
 *  - 每次请求先启动等待 STARTUP_MS = 30ms；
 *  - 随后按响应中“注释原始内容字节数”每 100 字节 1ms 向上取整推进模拟时钟；
 *  - 控制帧（包头、成员分帧索引等）只单列次数，不参与本教学传输计时。
 *
 * 故障注入：中途断流（stallAfterBytes）、坏摘要（corruptSha）、请求取消（AbortSignal）。
 * 模拟时钟由本模块计算；真实等待时长仅为 UX 呈现，可用 sleep 注入为 0。
 */

import type { CatalogEntry, NoteId, Sha256, SourceCatalog } from './types';

export const STARTUP_MS = 30;
export const BYTES_PER_TICK = 100;
export const TICK_MS = 1;

/** 模拟时钟：每 100 字节 1ms，向上取整 */
export function deliveryMsFor(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TICK) * TICK_MS;
}

export interface SimulatorSource {
  catalog: SourceCatalog;
  contentBySha: Map<Sha256, string>;
  /** 包成员分帧顺序（取自目录） */
  packageFrames: Map<string, CatalogEntry[]>;
}

export interface SimulatorFaults {
  /** 每个请求最多送达的内容字节（按内容字节计），到量即断流 */
  stallAfterBytes?: number | null;
  /** 坏摘要：送达的完整成员字节被篡改（长度与引用清单不变） */
  corruptSha?: Sha256 | null;
}

export interface DeliveredMember {
  sha256: Sha256;
  bytes: Uint8Array;
  complete: boolean;
}

export interface SimulatorResponse {
  ok: boolean;
  kind: 'single' | 'package';
  /** 单注摘要 / 包名 */
  target: string;
  /** 实际送达的原始内容字节 */
  delivered: DeliveredMember[];
  /** 实际送达内容字节数 */
  contentBytes: number;
  /** 目录声明的内容总字节 */
  declaredBytes: number;
  controlFrames: number;
  startupMs: number;
  deliveryMs: number;
  /** 模拟时钟总耗时 = startup + delivery（控制帧不计） */
  clockMs: number;
  error: string | null;
  missingBytes: number;
  cancelled: boolean;
  corruptSha: Sha256 | null;
}

export interface SimulatorRequest {
  kind: 'single' | 'package';
  noteId?: NoteId;
  sha256?: Sha256;
  packageId?: string;
  signal?: AbortSignal;
  faults?: SimulatorFaults;
}

export type SleepFn = (ms: number) => Promise<void>;

const realSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

export class AnnotationSimulator {
  constructor(
    public source: SimulatorSource,
    private sleep: SleepFn = realSleep,
  ) {}

  setSource(source: SimulatorSource): void {
    this.source = source;
  }

  framesOf(packageId: string): CatalogEntry[] {
    return this.source.packageFrames.get(packageId) ?? [];
  }

  /** 请求涉及的内容成员（来自目录，包名不作为内容可信依据） */
  private membersOf(req: SimulatorRequest): CatalogEntry[] {
    if (req.kind === 'single') {
      const e = this.source.catalog.entries.find(
        (x) => x.noteId === req.noteId && x.sha256 === req.sha256,
      );
      return e ? [e] : [];
    }
    return this.framesOf(req.packageId ?? '');
  }

  /** 目录声明的内容字节（用于计时；与是否断流无关） */
  declaredBytesOf(req: SimulatorRequest): number {
    return this.membersOf(req).reduce((s, m) => s + m.byteLength, 0);
  }

  controlFramesOf(req: SimulatorRequest): number {
    if (req.kind === 'single') return 1;
    return 1 + this.framesOf(req.packageId ?? '').length;
  }

  private rawBytes(entry: CatalogEntry): Uint8Array {
    const text = this.source.contentBySha.get(entry.sha256);
    return text === undefined ? new Uint8Array(0) : new TextEncoder().encode(text);
  }

  /**
   * 纯计算版本：不等待、不支持中途取消（取消视为未开始）。
   * 计时按实际送达字节，控制帧单列。
   */
  deliver(req: SimulatorRequest): SimulatorResponse {
    const members = this.membersOf(req);
    const startupMs = STARTUP_MS;
    const declaredBytes = members.reduce((s, m) => s + m.byteLength, 0);
    const controlFrames = this.controlFramesOf(req);
    const target = req.kind === 'single' ? req.sha256 ?? '' : req.packageId ?? '';
    const corrupt = req.faults?.corruptSha ?? null;

    const blank = (over: Partial<SimulatorResponse>): SimulatorResponse => ({
      ok: false,
      kind: req.kind,
      target,
      delivered: [],
      contentBytes: 0,
      declaredBytes,
      controlFrames,
      startupMs,
      deliveryMs: 0,
      clockMs: startupMs,
      error: null,
      missingBytes: declaredBytes,
      cancelled: false,
      corruptSha: corrupt,
      ...over,
    });

    if (members.length === 0) {
      return blank({
        controlFrames: 0,
        missingBytes: 0,
        error:
          req.kind === 'single'
            ? `目录中没有 ${req.noteId ?? ''}@${(req.sha256 ?? '').slice(0, 12)}… 这一项`
            : `目录中没有包 ${req.packageId ?? ''}`,
      });
    }
    if (req.signal?.aborted) {
      return blank({ cancelled: true, error: '已取消' });
    }

    const stall = req.faults?.stallAfterBytes ?? null;
    let budget = stall === null ? Infinity : stall;
    const delivered: DeliveredMember[] = [];
    let missing = 0;

    for (const m of members) {
      const bytes = this.rawBytes(m);
      const len = Math.min(m.byteLength, bytes.length);
      if (budget >= len) {
        budget -= len;
        delivered.push({ sha256: m.sha256, bytes, complete: true });
      } else if (budget > 0) {
        const part = bytes.slice(0, budget);
        missing += m.byteLength - part.length;
        budget = 0;
        delivered.push({ sha256: m.sha256, bytes: part, complete: false });
      } else {
        delivered.push({ sha256: m.sha256, bytes: new Uint8Array(0), complete: false });
        missing += m.byteLength;
      }
    }

    if (corrupt) {
      for (const d of delivered) {
        if (d.sha256 === corrupt && d.complete && d.bytes.length > 0) {
          const bad = d.bytes.slice();
          bad[0] ^= 0xff;
          d.bytes = bad;
        }
      }
    }

    const received = delivered.reduce((s, d) => s + d.bytes.length, 0);
    const deliveryMs = deliveryMsFor(received);
    return {
      ok: missing === 0,
      kind: req.kind,
      target,
      delivered,
      contentBytes: received,
      declaredBytes,
      controlFrames,
      startupMs,
      deliveryMs,
      clockMs: startupMs + deliveryMs,
      error: missing > 0 ? `中途断流：还缺 ${missing} 字节` : null,
      missingBytes: missing,
      cancelled: false,
      corruptSha: corrupt,
    };
  }

  /**
   * 真实推进版：先 30ms 启动等待，再按累计字节每 100 字节 1ms 推进，
   * 逐成员送达；中途可取消/断流，已完整送达的成员保留。
   */
  async request(req: SimulatorRequest): Promise<SimulatorResponse> {
    const members = this.membersOf(req);
    const startupMs = STARTUP_MS;
    const declaredBytes = members.reduce((s, m) => s + m.byteLength, 0);
    const controlFrames = this.controlFramesOf(req);
    const target = req.kind === 'single' ? req.sha256 ?? '' : req.packageId ?? '';
    const corrupt = req.faults?.corruptSha ?? null;
    const stall = req.faults?.stallAfterBytes ?? null;

    const base = (over: Partial<SimulatorResponse>): SimulatorResponse => ({
      ok: false,
      kind: req.kind,
      target,
      delivered: [],
      contentBytes: 0,
      declaredBytes,
      controlFrames,
      startupMs,
      deliveryMs: 0,
      clockMs: startupMs,
      error: null,
      missingBytes: declaredBytes,
      cancelled: false,
      corruptSha: corrupt,
      ...over,
    });

    if (members.length === 0) {
      return base({
        controlFrames: 0,
        missingBytes: 0,
        error:
          req.kind === 'single'
            ? `目录中没有 ${req.noteId ?? ''}@${(req.sha256 ?? '').slice(0, 12)}… 这一项`
            : `目录中没有包 ${req.packageId ?? ''}`,
      });
    }

    await this.sleep(startupMs);
    if (req.signal?.aborted) return base({ cancelled: true, error: '已取消' });

    const delivered: DeliveredMember[] = [];
    let sentBytes = 0;
    let budget = stall === null ? Infinity : stall;
    let prevTicks = 0;
    let cancelled = false;

    for (const m of members) {
      const bytes = this.rawBytes(m);
      const len = Math.min(m.byteLength, bytes.length);
      // 累计 ticks 之差 = 本成员传输时长（总和 = ⌈声明总字节/100⌉）
      const cumTicks = deliveryMsFor(Math.min(declaredBytes, sentBytes + m.byteLength));
      const wait = Math.max(0, cumTicks - prevTicks);
      prevTicks = cumTicks;
      await this.sleep(wait);

      if (req.signal?.aborted) {
        cancelled = true;
        break;
      }
      if (budget <= 0) {
        delivered.push({ sha256: m.sha256, bytes: new Uint8Array(0), complete: false });
        continue;
      }
      if (budget >= len) {
        budget -= len;
        delivered.push({ sha256: m.sha256, bytes, complete: true });
        sentBytes += m.byteLength;
      } else {
        const part = bytes.slice(0, budget);
        delivered.push({ sha256: m.sha256, bytes: part, complete: false });
        sentBytes += part.length;
        budget = 0;
      }
    }

    if (corrupt) {
      for (const d of delivered) {
        if (d.sha256 === corrupt && d.complete && d.bytes.length > 0) {
          const bad = d.bytes.slice();
          bad[0] ^= 0xff;
          d.bytes = bad;
        }
      }
    }

    const received = delivered.reduce((s, d) => s + d.bytes.length, 0);
    const deliveryMs = deliveryMsFor(received);
    const missing = declaredBytes - received;
    return {
      ok: !cancelled && missing === 0,
      kind: req.kind,
      target,
      delivered,
      contentBytes: received,
      declaredBytes,
      controlFrames,
      startupMs,
      deliveryMs,
      clockMs: startupMs + deliveryMs,
      error: cancelled ? '已取消' : missing > 0 ? `中途断流：还缺 ${missing} 字节` : null,
      missingBytes: missing,
      cancelled,
      corruptSha: corrupt,
    };
  }
}

/** 从目录与内容构造模拟器数据源 */
export function buildSimulatorSource(
  catalog: SourceCatalog,
  contents: Array<{ sha256: Sha256; text: string }>,
): SimulatorSource {
  const contentBySha = new Map<Sha256, string>();
  for (const c of contents) contentBySha.set(c.sha256, c.text);
  const packageFrames = new Map<string, CatalogEntry[]>();
  for (const e of catalog.entries) {
    const arr = packageFrames.get(e.packageId) ?? [];
    arr.push(e);
    packageFrames.set(e.packageId, arr);
  }
  return { catalog, contentBySha, packageFrames };
}
