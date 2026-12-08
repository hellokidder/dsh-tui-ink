/**
 * Markdown 渲染样例：直接看一段混合内容排出来是什么样。
 *
 *   node dev/md-demo.mjs [列宽]
 */
import { renderMarkdown } from '../src/markdown.js'

const width = Number(process.argv[2] ?? 72)
const sample = `# 标题一

这是一个段落，包含 **加粗**、*斜体*、~~删除线~~、\`inline code\` 和 [链接](https://example.com)。

## 列表

- 第一项，中文与 English 混排
- 第二项
  1. 嵌套有序
  2. 第二层

> 引用块里的文字
> 第二行

\`\`\`js
const a = 1
console.log(a)
\`\`\`

| 名称 | 说明 |
| --- | --- |
| resume | 恢复会话 |
| reload | 热重载 |

---
结束。
`

for (const line of renderMarkdown(sample, width)) console.log(line)
