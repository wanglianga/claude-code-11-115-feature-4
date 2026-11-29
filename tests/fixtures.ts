/** 测试夹具：带注释清单的图书（复用示例书结构与 DOM 无关的最小段落集） */
import type { BookJson } from '../src/types';

export function buildBookWithAnnotations(): BookJson {
  return {
    id: 'demo-shan-hai',
    title: '带注释的示例书',
    edition: 'v1',
    paragraphs: [
      { n: 1, type: 'body', text: '序言：用来测试关联注释。' },
      { n: 3, type: 'heading', level: 1, text: '第一章 起始' },
      { n: 4, type: 'body', text: '正文从段 4 起引用注一。' },
      { n: 5, type: 'body', text: '本章其余正文。' },
      { n: 7, type: 'heading', level: 1, text: '第二章 分岔' },
      { n: 8, type: 'body', text: '第二章引用注五与注一。' },
      { n: 12, type: 'heading', level: 1, text: '第三章 单注' },
      { n: 13, type: 'body', text: '第三章只引用注五。' },
      { n: 20, type: 'heading', level: 1, text: '第四章 孤注' },
      { n: 21, type: 'body', text: '第四章引用注十。' },
    ],
    toc: [
      { title: '第一章 起始', para: 3 },
      { title: '第二章 分岔', para: 7 },
      { title: '第三章 单注', para: 12 },
      { title: '第四章 孤注', para: 20 },
    ],
    annotations: {
      sourceId: 'local-notes-demo',
      sourceVersion: '2026-11-a',
      chapters: [
        { para: 3, noteIds: ['n1'] },
        { para: 7, noteIds: ['n5', 'n1'] },
        { para: 12, noteIds: ['n5'] },
        { para: 20, noteIds: ['n10'] },
      ],
    },
  };
}
