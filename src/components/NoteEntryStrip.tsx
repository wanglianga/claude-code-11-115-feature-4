import { useReader } from '../hooks/useReader';
import { useAnnotations } from '../hooks/useAnnotations';
import { store } from '../state/readerStore';
import { annotationStore } from '../state/annotationStore';

/**
 * 本章正文里直接引用的注号入口：按当前章在清单中的直接引用渲染为“注”芯片。
 * 打开时以当前阅读锚点（段号+码点）作为本次正文来源锚点。
 */
export function NoteEntryStrip() {
  const s = useReader();
  const a = useAnnotations();
  if (!a.book) return null;

  const startPara = store.chaptersInfo()[s.chapterIndex]?.startPara;
  const entry = a.chapterPlans.find((p) => p.manifest.para === startPara);
  if (!entry || entry.manifest.noteIds.length === 0) return null;

  return (
    <div className="note-strip">
      <span>本章关联注释：</span>
      {entry.manifest.noteIds.map((id) => {
        const ready = !!entry.ready;
        // 在线模式且未准备：允许瞬时取阅；离线模式必须有就绪记录
        const enabled = ready || !a.offlineMode;
        return (
          <button
            key={id}
            className="note-chip"
            disabled={!enabled}
            title={
              ready
                ? `从正文打开注 ${id}（离线可用）`
                : a.offlineMode
                  ? '本章尚未离线就绪，离线模式不能打开'
                  : `从正文打开注 ${id}（在线瞬时取阅，不入离线配额）`
            }
            onClick={() =>
              void annotationStore.openFromBody(id, { para: s.position.para, cp: s.position.cp })
            }
          >
            注 {id}
          </button>
        );
      })}
      {!entry.ready && <span className="tag warn">未离线就绪</span>}
      {entry.ready && entry.ready.catalogVersion !== a.pinnedVersion && (
        <span className="tag">已就绪版本 {entry.ready.catalogVersion}</span>
      )}
      {a.offlineMode && <span className="tag">离线模式</span>}
    </div>
  );
}
