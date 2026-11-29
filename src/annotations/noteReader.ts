/**
 * 注释阅读路径：从正文或注释锚点打开一条注，并在路径中处理嵌套/环。
 *
 *  - 每次打开记录本次来源锚点（正文段号+码点，或上一条注的引用位）；
 *  - 同一条注从不同地方进入，各自保留自己的来源锚点，返回时各归各位；
 *  - 嵌套遇到环：显示“已在阅读路径的位置”，不再无限开层。
 */

import type {
  NoteFrame,
  NoteId,
  NoteOrigin,
  OpenLogEntry,
  Sha256,
  StoredNote,
} from './types';

export interface NoteLookup {
  /** 按摘要取缓存的已解析注释 */
  bySha(sha: Sha256): Promise<StoredNote | undefined>;
}

export interface NoteOpenResult {
  ok: boolean;
  frame?: NoteFrame;
  /** 遇到环：该注已在路径中的帧号 */
  cycleAt?: number;
  reason?: string;
}

/** 打开一句话：给正文锚点 + 注号/摘要 */
export async function openNoteFromBody(
  lookup: NoteLookup,
  noteId: NoteId,
  sha256: Sha256,
  origin: { para: number; cp: number },
  transient: boolean,
): Promise<NoteOpenResult> {
  const stored = await lookup.bySha(sha256);
  if (!stored) {
    return { ok: false, reason: `注释 ${noteId}（${sha256.slice(0, 12)}…）不在离线缓存中，且当前离线` };
  }
  return {
    ok: true,
    frame: {
      noteId,
      sha256,
      text: stored.text,
      refs: stored.refs,
      origin: { kind: 'body', para: origin.para, cp: origin.cp },
      transient,
    },
  };
}

/** 已在某条注里点击第 refIndex 个引用 */
export function makeNoteOrigin(from: NoteFrame, refIndex: number): NoteOrigin {
  return { kind: 'note', fromNoteId: from.noteId, fromSha: from.sha256, refIndex };
}

/**
 * 在阅读路径基础上打开下一层。路径按摘要判定环：
 * 若目标摘要已出现在路径中，就不入栈，返回它的位置（不无限开层）。
 */
export async function openNoteInPath(
  lookup: NoteLookup,
  path: NoteFrame[],
  target: { noteId: NoteId; sha256: Sha256 },
  origin: NoteOrigin,
  transient: boolean,
): Promise<NoteOpenResult> {
  const existingIdx = path.findIndex((f) => f.sha256 === target.sha256);
  if (existingIdx >= 0) {
    return { ok: false, cycleAt: existingIdx, reason: `注释 ${target.noteId} 已在阅读路径第 ${existingIdx + 1} 层` };
  }
  const stored = await lookup.bySha(target.sha256);
  if (!stored) {
    return { ok: false, reason: `注释 ${target.noteId}（${target.sha256.slice(0, 12)}…）不在离线缓存中` };
  }
  return {
    ok: true,
    frame: {
      noteId: target.noteId,
      sha256: target.sha256,
      text: stored.text,
      refs: stored.refs,
      origin,
      transient,
    },
  };
}

/** 已打开记录的日志（内存 + 可选持久化由 store 负责） */
export class OpenLog {
  private entries: OpenLogEntry[] = [];
  private seq = 0;

  record(noteId: NoteId, sha256: Sha256, origin: NoteOrigin, at = Date.now()): OpenLogEntry {
    const e: OpenLogEntry = { noteId, sha256, origin, at: at + this.seq++ };
    this.entries.push(e);
    if (this.entries.length > 200) this.entries.shift();
    return e;
  }

  list(): OpenLogEntry[] {
    return [...this.entries];
  }

  clear(): void {
    this.entries = [];
  }
}
