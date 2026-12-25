# Eisenhower Matrix (Diary) · 日记四象限

把 **Eisenhower Matrix** 的四象限界面架在 **个人日记的待办** 上：日记里的 `- [ ]` 行是唯一的任务来源，矩阵只是它的视图。给一条待办加上 `#q1`–`#q4` 中的任意一个，它就出现在对应象限；在矩阵里勾选、改字、拖拽换象限，都会写回日记里那**同一行**。

Fork 自 [oamadorr/eisenhower-matrix-obsidian](https://github.com/oamadorr/eisenhower-matrix-obsidian) **v1.3.0**（MIT）。原版把任务存在单个 `Eisenhower Matrix.md` 里；本 fork 重写了数据层，界面、弹窗、拖拽和样式基本沿用原版。上游代码以 tag `1.3.0` 留在本地 Git 历史里，可用 `git diff 1.3.0` 查看全部分歧。

## 用法

在任意日记待办行尾加上象限标签即可：

```markdown
- [ ] 给陆鸽写首发文案 #q1 📅 2026-12-26
- [ ] 整理卧室 #q2
- [ ] 研究小红书封面 #q4 👤 小王
```

| 标签 | 象限 | 含义 |
| --- | --- | --- |
| `#q1` | Do Now | 紧急 + 重要 |
| `#q2` | Schedule | 重要 + 不紧急，配 `📅 截止日` |
| `#q3` | Delegate | 紧急 + 不重要，配 `👤 负责人` |
| `#q4` | Eliminate | 不紧急 + 不重要，移入时自动勾选完成 |

规范写法：`- [ ] 文本 #qN 👤 负责人 📅 YYYY-MM-DD`（顺序不强制，解析时都会认出来；写回时按这个顺序整理）。四个标签名、扫描目录、排除目录都能在设置里改。

### 行为约定

- **只认带标签的待办**：没标签的 `- [ ]` 完全不进入矩阵，也不受影响——装上就是空矩阵。
- **只改那一行**：勾选只翻转 `[ ]`/`[x]`；换象限、改文字只重写你操作的那一行，其余行（frontmatter、标题、正文、缩进的子项）逐字节保留。
- **写前校验**：先按行号核对原文，行没了或变了就退回到全文件唯一匹配；匹配不到或重名不止一条时视为冲突，提示刷新、不落盘。
- **顺序自动排**：象限内按截止日升序（无日期排最后），再按来源日记由新到旧；不支持手动拖动排序，跨象限拖拽仍然可以。
- **已完成任务**：只显示来源日记在最近 7 天内的（可调，`-1` 表示完全隐藏）；更早的留在日记里。
- **移出矩阵 ≠ 删除**：卡片上的 `×` 只是去掉象限标签，待办原样留在日记中。
- **来源徽章**：每张卡片右侧的 `12-25` 是来源日记日期，点一下跳到那篇日记的对应行。
- **新建任务**：矩阵输入框 / 命令面板新建的任务写进当天日记（默认 `10-个人日记/{{YYYY}}/{{YYYY-MM-DD}}.md`），优先追加到 `## 今天要完成的事` 的最后一条任务之后；当天日记不存在就新建（可选套模板）。
- **子项**：紧跟任务行、有缩进的后续行显示为可折叠子项（只读）；缩进的 `- [ ]` 不算独立任务。
- 取消「离开计划象限清空 📅」「离开委派清空 👤」：日期和负责人是事实，换象限时保留。

## 设置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| Diary folder | `10-个人日记` | 只扫描这个目录下的 markdown |
| Excluded folders | `10-个人日记/模板` | 每行一个目录，扫描时跳过 |
| Quadrant tags | `#q1` `#q2` `#q3` `#q4` | 四个象限各自的标签（自动补 `#`） |
| Show completed tasks for (days) | `7` | 已完成任务按来源日记日期保留天数；`-1` 不显示 |
| New task heading | `今天要完成的事` | 当天日记中有这个标题就插到它名下最后一条任务后 |
| Daily note path | `10-个人日记/{{YYYY}}/{{YYYY-MM-DD}}.md` | 新任务落点，支持 `{{YYYY}} {{MM}} {{DD}} {{YYYY-MM-DD}}` |
| Daily template | 空 | 新建当天日记时的模板，支持 `{{date}}`、`{{date:YYYY/MM/DD}}`、`{{title}}` |
| Auto-complete Eliminate | 开 | 移入 `#q4` 时自动勾选完成，移出时取消 |

## 安装

把 `main.js`、`manifest.json`、`styles.css` 拷贝（或软链接整个目录）到 vault 的 `.obsidian/plugins/diary-eisenhower-matrix/`，在「第三方插件」里启用 **Eisenhower Matrix (Diary)**。可与原版同时安装，但两者各出一个视图；不需要原版时停用即可。插件 id 与原版不同（`diary-eisenhower-matrix`），互不覆盖。

## 开发与测试

纯 JavaScript、无构建步骤，`main.js` 单文件；纯函数模型与 Obsidian 运行时分离，`node --test` 直接跑：

```bash
npm test          # 等价于 node --test tests/model.test.js
```

纯函数一览：`parseTaskLine / formatTaskLine / lineSetDone / lineSetQuadrant / lineClearQuadrant / lineSetText / lineSetDate / lineSetPerson / extractTasks / buildMatrix / replaceTaskLine / insertTaskIntoSection / expandDate / renderTemplate`。

## 与上游的差异清单

- 数据源从单个 `Eisenhower Matrix.md`（四段 `##` 标题）改为扫描日记目录里的 `- [ ]` 行；去掉整文件重写与 `ops.*(doc, tag, index)` 模型。
- 象限标记改为行内标签 `#qN`；截止日 `📅`、负责人 `👤` 沿用原版写法；任何象限都显示日期/负责人徽章（原版只在 Schedule/Delegate 显示）。
- 去掉象限内手动排序（`reorder`）与「删除任务」，删除改为「移出矩阵（去掉标签）」。
- 新任务落入当天日记，不再写独立数据文件；支持日记模板。
- 卡片增加来源日记日期徽章，点击跳转；空矩阵时显示引导提示。
- 设置页全部换成日记版选项。

## License

MIT，见 [LICENSE](LICENSE)。原版版权归 Amador Rosa 所有；本 fork 保留原许可与署名。
