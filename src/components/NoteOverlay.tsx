import { useAnnotations } from '../hooks/useAnnotations';
import { annotationStore } from '../state/annotationStore';
import type { NoteFrame } from '../annotations/types';

/** 把注释正文里的 [[nX]] 渲染成可点击的引用；其余文本原样显示 */
function renderNoteText(frame: NoteFrame) {
  const parts: React.ReactNode[] = [];
  const re = /\[\[([^\]\s]+)\]\]/g;
  let last = 0;
  let refIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(frame.text)) !== null) {
    if (m.index > last) parts.push(frame.text.slice(last, m.index));
    const idx = refIndex++;
    const already = annotationStore.cycleIndexForRef(m[1]);
    parts.push(
      <button
        key={`${m.index}-${idx}`}
        className="note-ref"
        title={already >= 0 ? `已在阅读路径第 ${already + 1} 层，点击不会无限开层` : '打开注释'}
        onClick={() => void annotationStore.openRef(idx)}
      >
        {m[1]}
      </button>,
    );
    last = m.index + m[0].length;
  }
  if (last < frame.text.length) parts.push(frame.text.slice(last));
  return parts;
}

function originLabel(f: NoteFrame): string {
  if (f.origin.kind === 'body') return `正文 段 ${f.origin.para} · 码点 ${f.origin.cp}`;
  return `注 ${f.origin.fromNoteId} 的第 ${f.origin.refIndex + 1} 个引用`;
}

export function NoteOverlay() {
  const a = useAnnotations();
  const frames = a.path.frames;
  if (frames.length === 0 && !a.path.error && !a.path.cycle) return null;
  const cur = frames[frames.length - 1];

  return (
    <div className="note-overlay">
      <div className="note-window">
        <div className="note-head">
          <span className="note-title">{cur ? `注 ${cur.noteId}` : '注释'}</span>
          <span className="note-sha" title={cur?.sha256}>
            {cur ? `${cur.sha256.slice(0, 16)}…` : ''}
          </span>
          <span className="spacer" />
          <button onClick={() => annotationStore.back()} disabled={frames.length <= 1}>
            ← 返回
          </button>
          <button onClick={() => annotationStore.closePath()}>关闭</button>
        </div>
        <div className="note-path">
          路径：
          {frames.map((f, i) => (
            <span key={`${f.sha256}-${i}`} className={`note-crumb ${i === frames.length - 1 ? 'cur' : ''}`}>
              {f.noteId}
            </span>
          ))}
        </div>
        {a.path.cycle && (
          <div className="note-cycle">
            环：注 {a.path.cycle.noteId} 已在阅读路径第 {a.path.cycle.frameIndex + 1} 层，不再开新层。
          </div>
        )}
        {a.path.error && <div className="note-error">{a.path.error}</div>}
        {cur && (
          <>
            <div className="note-origin">
          本次来源锚点：{originLabel(cur)}
          {a.pathCatalogVersion && <span className="tag">固定目录 {a.pathCatalogVersion}</span>}
          {cur.transient && <span className="tag warn">在线瞬时取阅（未入离线配额）</span>}
          {cur.transient && a.lastTransientRequest && (
            <span className="tag">
              本次请求：内容 {a.lastTransientRequest.contentBytes}B · 控制 {a.lastTransientRequest.controlFrames} 次 · 启动+
              传输 {a.lastTransientRequest.endMs}ms（{a.lastTransientRequest.ok ? '成功' : '失败'}）
            </span>
          )}
        </div>
            <div className="note-body">{renderNoteText(cur)}</div>
            {cur.refs.length > 0 && (
              <div className="note-refs">
                内部引用：
                {cur.refs.map((r, i) => (
                  <button key={i} className="note-ref" onClick={() => void annotationStore.openRef(i)}>
                    {r}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        {a.openLog.length > 0 && (
          <details className="note-log">
            <summary>打开记录（{a.openLog.length}）</summary>
            <ul>
              {[...a.openLog].reverse().slice(0, 12).map((e, i) => (
                <li key={i}>
                  {e.noteId} ←{' '}
                  {e.origin.kind === 'body'
                    ? `正文 段 ${e.origin.para}·码点 ${e.origin.cp}`
                    : `注 ${e.origin.fromNoteId} 引用 #${e.origin.refIndex + 1}`}
                </li>
              ))}
            </ul>
          </details>
        )}
        <p className="hint">
          每次打开都记录来源锚点；同一条注从正文与从别的注进入，各自回到各自的来源。环只提示位置，不无限开层。
        </p>
      </div>
    </div>
  );
}
