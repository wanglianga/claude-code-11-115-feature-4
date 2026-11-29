import { useEffect, useRef } from 'react';
import { useReader } from '../hooks/useReader';
import { store } from '../state/readerStore';
import { HEADING_SCALE } from '../engine/layout';

/**
 * 连续阅读：整章段落顺序渲染、滚动阅读。
 * 位置随滚动更新为“首个可见段”的段首锚点（段内码点归零，
 * 精确到码点的锚点以分页模式为准）。
 */
export function ContinuousView() {
  const s = useReader();
  const scrollRef = useRef<HTMLDivElement>(null);
  const paras = store.chapterParagraphs(s.chapterIndex);
  const raf = useRef(0);

  // 进入本章时滚动到当前位置所在段
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const el = box.querySelector<HTMLElement>(`[data-para="${s.position.para}"]`);
    if (el) box.scrollTop = el.offsetTop - 8;
    // 仅在章切换时恢复滚动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.chapterIndex]);

  const onScroll = () => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      const box = scrollRef.current;
      if (!box) return;
      const top = box.scrollTop + 4;
      const children = box.querySelectorAll<HTMLElement>('[data-para]');
      for (const el of children) {
        if (el.offsetTop + el.offsetHeight > top) {
          const para = Number(el.dataset.para);
          if (Number.isInteger(para)) store.setPositionFromScroll(para);
          break;
        }
      }
    });
  };

  const { fontSize, lineHeight, fontFamily } = s.settings;
  return (
    <div className="continuous-scroll" ref={scrollRef} onScroll={onScroll}>
      <div
        className="continuous-body"
        style={{ fontSize, lineHeight, fontFamily }}
      >
        {paras.map((p) =>
          p.type === 'heading' ? (
            <div
              key={p.n}
              data-para={p.n}
              className="c-para c-heading"
              style={{ fontSize: fontSize * HEADING_SCALE }}
            >
              {p.text || ' '}
            </div>
          ) : (
            <div key={p.n} data-para={p.n} className={`c-para ${p.text === '' ? 'c-empty' : ''}`}>
              {p.text === '' ? ' ' : p.text}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
