"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/* Stub the Obsidian runtime so the pure model can be tested in plain Node */
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "obsidian") {
    return {
      Plugin: class {},
      ItemView: class {},
      PluginSettingTab: class {},
      Setting: class {},
      Menu: class {},
      Modal: class {},
      Notice: class {},
      MarkdownRenderer: {},
      Component: class {},
      Keymap: {},
      Platform: {},
      TFile: class {},
      normalizePath: (p) => p,
      setIcon: () => {},
    };
  }
  return origLoad.call(this, request, ...rest);
};

const Plugin = require("../main.js");
const m = Plugin.model;
const QT = m.DEFAULT_SETTINGS.qTags;

test("parse: canonical diary line", () => {
  const t = m.parseTaskLine("- [ ] 买牛奶 #q2 👤 小王 📅 2026-12-30", QT);
  assert.deepEqual(t, {
    done: false,
    text: "买牛奶",
    q: "schedule",
    date: "2026-12-30",
    person: "小王",
  });
});

test("parse: done mark, other tags kept in text, person with space", () => {
  const t = m.parseTaskLine("- [x] 写文案 #真实感受 #q3 👤 阿 May", QT);
  assert.equal(t.done, true);
  assert.equal(t.q, "delegate");
  assert.equal(t.text, "写文案 #真实感受");
  assert.equal(t.person, "阿 May");
  assert.equal(t.date, null);
});

test("parse: untagged task and non-task line", () => {
  assert.equal(m.parseTaskLine("- [ ] 普通待办", QT).q, null);
  assert.equal(m.parseTaskLine("- [ ] 普通待办", QT).text, "普通待办");
  assert.equal(m.parseTaskLine("- 普通列表项", QT), null);
  assert.equal(m.parseTaskLine("  - [ ] 缩进的子项 #q1", QT), null);
});

test("parse: quadrant tag must stand alone as a token", () => {
  const t = m.parseTaskLine("- [ ] 看 #q10 和 #q1x 不是象限 #q1", QT);
  assert.equal(t.q, "do");
  assert.equal(t.text, "看 #q10 和 #q1x 不是象限");
});

test("format: canonical round trip", () => {
  const line = "- [ ] 买牛奶 #q2 👤 小王 📅 2026-12-30";
  assert.equal(m.formatTaskLine(m.parseTaskLine(line, QT), QT), line);
});

test("lineSetQuadrant: swaps only the tag, keeps text/date/person/links", () => {
  const line = "- [ ] 看房 [[看房笔记]] #选题 #q2 👤 小王 📅 2026-12-31";
  assert.equal(
    m.lineSetQuadrant(line, "do", QT),
    "- [ ] 看房 [[看房笔记]] #选题 #q1 👤 小王 📅 2026-12-31"
  );
});

test("moveTaskLine: moves across quadrants without ticking anything off", () => {
  const line = "- [ ] 看房 [[看房笔记]] #q2 👤 小王 📅 2026-12-31";
  assert.equal(
    m.moveTaskLine(line, "do", { qTags: QT }),
    "- [ ] 看房 [[看房笔记]] #q1 👤 小王 📅 2026-12-31"
  );
  assert.equal(
    m.moveTaskLine("- [x] 做完的事 #q1", "delegate", { qTags: QT, person: "阿 May" }),
    "- [x] 做完的事 #q3 👤 阿 May"
  );
});

test("moveTaskLine: eliminate clears the tick (dropped is not completed)", () => {
  assert.equal(
    m.moveTaskLine("- [x] 不做了 #q1 📅 2026-12-30", "eliminate", { qTags: QT }),
    "- [ ] 不做了 #q4 📅 2026-12-30"
  );
  // moving back out leaves it pending, nothing was completed in between
  assert.equal(
    m.moveTaskLine("- [ ] 想想再说 #q4", "schedule", { qTags: QT, date: "2027-01-05" }),
    "- [ ] 想想再说 #q2 📅 2027-01-05"
  );
  // legacy v0.2 lines: [x] #q4 was auto-ticked by the old plugin
  assert.equal(
    m.moveTaskLine("- [x] 测试一下新版四象限 #q4", "do", { qTags: QT }),
    "- [ ] 测试一下新版四象限 #q1"
  );
});

test("buildMatrix: Eliminate keeps dropped tasks regardless of done window", () => {
  const tasks = [
    m.parseTaskLine("- [ ] 最近舍弃 #q4", QT),
    m.parseTaskLine("- [x] 很久以前遗留的舍弃 #q4", QT),
    m.parseTaskLine("- [x] 很久以前完成 #q1", QT),
  ];
  for (const t of tasks) {
    t.sourceDate = "2026-11-01";
    t.path = "10-个人日记/2026/2026-11-01.md";
  }
  const data = m.buildMatrix(tasks, { today: "2026-12-26", doneWithinDays: 7 });
  assert.deepEqual(data.eliminate.map((t) => t.text), ["最近舍弃", "很久以前遗留的舍弃"]);
  assert.deepEqual(data.do, []);
});

test("lineSetText: new text, tag/assignee/date preserved", () => {
  const line = "- [ ] 旧文案 #q2 👤 小王 📅 2026-12-30";
  assert.equal(
    m.lineSetText(line, "新文案", QT),
    "- [ ] 新文案 #q2 👤 小王 📅 2026-12-30"
  );
});

test("lineSetDone: flips only the checkbox mark, rest byte-identical", () => {
  const raw = "- [ ]  多  个空格 #q1";
  assert.equal(m.lineSetDone(raw, true), "- [x]  多  个空格 #q1");
  assert.equal(m.lineSetDone("- [X] done #q1", false), "- [ ] done #q1");
});

test("lineClearQuadrant: removes the tag, keeps the line", () => {
  assert.equal(
    m.lineClearQuadrant("- [ ] 整理卧室 #q2 👤 小王", QT),
    "- [ ] 整理卧室 👤 小王"
  );
});

test("extractTasks: top-level only, children attached, source date from filename", () => {
  const content = [
    "---",
    "tags:",
    "  - diary",
    "---",
    "",
    "# 2026-12-25",
    "",
    "- [ ] 写周报 #q1",
    "  - 拆分三条",
    "  - 附数据",
    "",
    "  - [ ] 缩进子任务 #q2",
    "- [x] 跑通流程 #q4",
    "- [ ] 没标签的待办",
    "正文",
  ].join("\n");

  const tasks = m.extractTasks(content, { path: "10-个人日记/2026/2026-12-25.md", qTags: QT });
  assert.equal(tasks.length, 3); /* 缩进的 - [ ] 不算独立任务 */
  assert.equal(tasks[0].text, "写周报");
  assert.equal(tasks[0].q, "do");
  assert.equal(tasks[0].line, 7);
  assert.equal(tasks[1].done, true);
  assert.equal(tasks[1].q, "eliminate");
  assert.equal(tasks[2].text, "没标签的待办");
  assert.equal(tasks[2].q, null);
});

test("extractTasks: children stop at a blank line, keep indentation bytes", () => {
  const content = "- [ ] 甲 #q1\n  - 子项一\n    - 孙项\n\n  - [ ] 隔了空行的缩进任务 #q2\n";
  const tasks = m.extractTasks(content, { path: "x.md", qTags: QT });
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].children, ["  - 子项一", "    - 孙项"]);
  assert.equal(m.dayFromPath("x.md"), "");
});

test("extractTasks: CRLF files", () => {
  const content = "# 2026-12-25\r\n\r\n- [ ] 写周报 #q1\r\n  - 子项\r\n";
  const tasks = m.extractTasks(content, { path: "10-个人日记/2026/2026-12-25.md", qTags: QT });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, "写周报");
  assert.deepEqual(tasks[0].children, ["  - 子项"]);
});

function mk(q, extra = {}) {
  const text = extra.text || "任务";
  const date = extra.date || null;
  const person = extra.person || null;
  const task = { done: false, q, date, person, ...extra };
  const raw = m.formatTaskLine(
    { done: task.done, text, q, date, person },
    QT
  );
  return {
    path: "10-个人日记/2026/2026-12-25.md",
    line: 0,
    raw,
    sourceDate: "2026-12-25",
    text,
    ...task,
  };
}

function flat(data) {
  return Object.values(data).map((list) => list.map((t) => t.text));
}

test("buildMatrix: untagged ignored, quadrants grouped", () => {
  const data = m.buildMatrix(
    [mk("do", { text: "a" }), mk(null, { text: "none" }), mk("eliminate", { text: "d" })],
    { today: "2026-12-26", doneWithinDays: 7 }
  );
  assert.deepEqual(flat(data), [["a"], [], [], ["d"]]);
});

test("buildMatrix: sorts by due date, undated last, newer diary first", () => {
  const tasks = [
    mk("schedule", { text: "无日期" }),
    mk("schedule", { text: "12-31", date: "2026-12-31" }),
    mk("schedule", { text: "12-28", date: "2026-12-28" }),
    mk("schedule", { text: "无日期-昨天", sourceDate: "2026-12-24", path: "10-个人日记/2026/2026-12-24.md" }),
  ];
  const data = m.buildMatrix(tasks, { today: "2026-12-26", doneWithinDays: 7 });
  assert.deepEqual(
    data.schedule.map((t) => t.text),
    ["12-28", "12-31", "无日期", "无日期-昨天"]
  );
});

test("buildMatrix: done tasks only within the diary window", () => {
  const tasks = [
    mk("do", { text: "今天完成", done: true, sourceDate: "2026-12-26" }),
    mk("do", { text: "三天前完成", done: true, sourceDate: "2026-12-23" }),
    mk("do", { text: "很久前完成", done: true, sourceDate: "2026-11-01" }),
    mk("do", { text: "还没做" }),
  ];
  const data = m.buildMatrix(tasks, { today: "2026-12-26", doneWithinDays: 7 });
  assert.deepEqual(
    data.do.map((t) => t.text).sort(),
    ["三天前完成", "今天完成", "还没做"].sort()
  );
  const none = m.buildMatrix(tasks, { today: "2026-12-26", doneWithinDays: -1 });
  assert.deepEqual(none.do.map((t) => t.text), ["还没做"]);
});

test("replaceTaskLine: rewrites only the acted line", () => {
  const content = "# 2026-12-25\n\n- [ ] a #q1\n- [ ] b #q2\n";
  const target = { line: 2, raw: "- [ ] a #q1" };
  const r = m.replaceTaskLine(content, target, (raw) => m.lineSetQuadrant(raw, "delegate", QT));
  assert.equal(r.changed, true);
  assert.equal(r.line, 2);
  assert.equal(r.content, "# 2026-12-25\n\n- [ ] a #q3\n- [ ] b #q2\n");
});

test("replaceTaskLine: falls back to unique match when the line moved", () => {
  const content = "# 标题\n- [ ] a #q1\n另起一行\n- [ ] b #q2\n";
  const target = { line: 1, raw: "- [ ] b #q2" };
  const r = m.replaceTaskLine(content, target, (raw) => m.lineSetDone(raw, true));
  assert.equal(r.line, 3);
  assert.equal(r.content, "# 标题\n- [ ] a #q1\n另起一行\n- [x] b #q2\n");
});

test("replaceTaskLine: conflict when line changed or ambiguous, file untouched", () => {
  const content = "- [ ] x #q1\n- [ ] y #q2\n";
  assert.throws(
    () => m.replaceTaskLine(content, { line: 0, raw: "- [ ] x #q2" }, (raw) => raw),
    m.ConflictError
  );
  const dup = "- [ ] same #q1\n- [ ] same #q1\n";
  assert.throws(
    () => m.replaceTaskLine(dup, { line: 9, raw: "- [ ] same #q1" }, (raw) => raw),
    m.ConflictError
  );
});

test("replaceTaskLine: no-op transform leaves content byte-identical", () => {
  const content = "- [ ] a #q1\n";
  const r = m.replaceTaskLine(content, { line: 0, raw: "- [ ] a #q1" }, (raw) => raw);
  assert.equal(r.changed, false);
  assert.equal(r.content, content);
});

test("extractTasks: board comes from sub-heading inside the tasks section", () => {
  const content = [
    "# 2026-12-27",
    "",
    "## 今天要完成的事",
    "",
    "### 自媒体主线",
    "- [ ] 剪 EP03 #q1",
    "  - 子项",
    "### 2.个人提升支线",
    "- [ ] 朗读 #q3",
    "- [ ] 没标签的待办",
    "",
    "## 今天想记住的事",
    "### 不是板块",
    "- [ ] 复盘里的任务 #q2",
    "",
  ].join("\n");
  const tasks = m.extractTasks(content, { path: "10-个人日记/2026/2026-12-27.md", qTags: QT });
  assert.deepEqual(
    tasks.map((t) => [t.text, t.board]),
    [
      ["剪 EP03", "自媒体主线"],
      ["朗读", "个人提升支线"],
      ["没标签的待办", "个人提升支线"],
      ["复盘里的任务", null],
    ]
  );
  assert.deepEqual(tasks[0].children, ["  - 子项"]);
});

test("cleanBoardName: strips optional numbering", () => {
  assert.equal(m.cleanBoardName("1.主线"), "主线");
  assert.equal(m.cleanBoardName("2、 生活"), "生活");
  assert.equal(m.cleanBoardName("三.热爱生活"), "热爱生活");
  assert.equal(m.cleanBoardName("自媒体主线"), "自媒体主线");
});

test("insertTaskIntoSection: with board, appends under that subsection", () => {
  const content = [
    "## 今天要完成的事",
    "",
    "### 自媒体主线",
    "- [ ] 已有主线 #q1",
    "  - 子项",
    "",
    "### 热爱生活",
    "- [ ] 买菜 #q2",
    "",
    "## 今天想记住的事",
    "",
  ].join("\n");
  const out = m.insertTaskIntoSection(content, "今天要完成的事", "- [ ] 新主线 #q2", "自媒体主线");
  assert.equal(
    out,
    [
      "## 今天要完成的事",
      "",
      "### 自媒体主线",
      "- [ ] 已有主线 #q1",
      "  - 子项",
      "- [ ] 新主线 #q2",
      "",
      "### 热爱生活",
      "- [ ] 买菜 #q2",
      "",
      "## 今天想记住的事",
      "",
    ].join("\n")
  );
});

test("insertTaskIntoSection: with board, creates the subsection when missing", () => {
  const content = [
    "## 今天要完成的事",
    "",
    "### 自媒体主线",
    "- [ ] 已有主线 #q1",
    "",
    "## 今天想记住的事",
    "",
  ].join("\n");
  const out = m.insertTaskIntoSection(content, "今天要完成的事", "- [ ] 朗读 #q3", "个人提升支线");
  assert.equal(
    out,
    [
      "## 今天要完成的事",
      "",
      "### 自媒体主线",
      "- [ ] 已有主线 #q1",
      "",
      "### 个人提升支线",
      "- [ ] 朗读 #q3",
      "",
      "## 今天想记住的事",
      "",
    ].join("\n")
  );
});

test("insertTaskIntoSection: with board, inserts into an empty existing subsection", () => {
  const content = [
    "## 今天要完成的事",
    "",
    "### 自媒体主线",
    "",
    "### 热爱生活",
    "",
  ].join("\n");
  const out = m.insertTaskIntoSection(content, "今天要完成的事", "- [ ] 剪片 #q1", "自媒体主线");
  assert.equal(
    out,
    [
      "## 今天要完成的事",
      "",
      "### 自媒体主线",
      "- [ ] 剪片 #q1",
      "",
      "### 热爱生活",
      "",
    ].join("\n")
  );
});

test("deleteTaskLine: removes the task line and its indented sub-items only", () => {
  const content = [
    "# 2026-12-26",
    "",
    "## 今天要完成的事",
    "- [ ] 保留 #q2",
    "- [ ] 删掉我 #q1",
    "  - 子项一",
    "  - 子项二",
    "- [ ] 也保留 #q2",
    "",
  ].join("\n");
  const r = m.deleteTaskLine(content, { line: 4, raw: "- [ ] 删掉我 #q1" });
  assert.equal(r.changed, true);
  assert.equal(
    r.content,
    [
      "# 2026-12-26",
      "",
      "## 今天要完成的事",
      "- [ ] 保留 #q2",
      "- [ ] 也保留 #q2",
      "",
    ].join("\n")
  );
});

test("deleteTaskLine: keeps CRLF and does not leave a doubled blank line", () => {
  const content = "# 日记\r\n\r\n- [ ] 删掉 #q3\r\n\r\n## 下一段\r\n正文\r\n";
  const r = m.deleteTaskLine(content, { line: 2, raw: "- [ ] 删掉 #q3" });
  assert.equal(r.content, "# 日记\r\n\r\n## 下一段\r\n正文\r\n");
});

test("deleteTaskLine: conflict on missing or ambiguous line, nothing written", () => {
  const content = "- [ ] a #q1\n- [ ] b #q2\n";
  assert.throws(
    () => m.deleteTaskLine(content, { line: 0, raw: "- [ ] 不存在 #q1" }),
    m.ConflictError
  );
  const dup = "- [ ] same #q1\n- [ ] same #q1\n";
  assert.throws(() => m.deleteTaskLine(dup, { line: 5, raw: "- [ ] same #q1" }), m.ConflictError);
});

test("insertTaskIntoSection: appends under the heading after its last task", () => {
  const content = [
    "# 2026-12-26",
    "",
    "## 今天要完成的事",
    "- [ ] 已有任务 #q1",
    "  - 子项",
    "",
    "## 今天想记住的事",
    "正文",
    "",
  ].join("\n");
  const out = m.insertTaskIntoSection(content, "今天要完成的事", "- [ ] 新任务 #q2");
  assert.equal(
    out,
    [
      "# 2026-12-26",
      "",
      "## 今天要完成的事",
      "- [ ] 已有任务 #q1",
      "  - 子项",
      "- [ ] 新任务 #q2",
      "",
      "## 今天想记住的事",
      "正文",
      "",
    ].join("\n")
  );
});

test("insertTaskIntoSection: empty heading section gets the first task", () => {
  const content = "## 今天要完成的事\n\n## 其他\n内容\n";
  const out = m.insertTaskIntoSection(content, "今天要完成的事", "- [ ] 第一件事 #q1");
  assert.equal(out, "## 今天要完成的事\n- [ ] 第一件事 #q1\n\n## 其他\n内容\n");
});

test("insertTaskIntoSection: without the heading, creates the tasks section at the end", () => {
  assert.equal(
    m.insertTaskIntoSection("# 2026-12-26\n\n今天随便写写\n", "今天要完成的事", "- [ ] a #q1"),
    "# 2026-12-26\n\n今天随便写写\n\n## 今天要完成的事\n- [ ] a #q1\n"
  );
  assert.equal(
    m.insertTaskIntoSection("", "今天要完成的事", "- [ ] a #q1"),
    "## 今天要完成的事\n- [ ] a #q1\n"
  );
  assert.equal(
    m.insertTaskIntoSection("# 2026-12-26\r\n\r\n正文\r\n", "今天要完成的事", "- [ ] a #q1"),
    "# 2026-12-26\r\n\r\n正文\r\n\r\n## 今天要完成的事\r\n- [ ] a #q1\r\n"
  );
});

test("insertTaskIntoSection: without the heading, builds the board skeleton from settings", () => {
  const boards = ["自媒体主线", "个人提升支线", "热爱生活"];
  assert.equal(
    m.buildDiarySkeleton("今天要完成的事", boards),
    [
      "## 今天要完成的事",
      "",
      "### 自媒体主线",
      "",
      "### 个人提升支线",
      "",
      "### 热爱生活",
      "",
    ].join("\n")
  );
  assert.equal(m.buildDiarySkeleton("今天要完成的事", []), "## 今天要完成的事\n");
  assert.equal(m.buildDiarySkeleton("", boards), "");

  const out = m.insertTaskIntoSection(
    "# 2026-12-26\n\n随手记一句\n",
    "今天要完成的事",
    "- [ ] 朗读 #q3",
    "个人提升支线",
    { boards }
  );
  assert.equal(
    out,
    [
      "# 2026-12-26",
      "",
      "随手记一句",
      "",
      "## 今天要完成的事",
      "",
      "### 自媒体主线",
      "",
      "### 个人提升支线",
      "- [ ] 朗读 #q3",
      "",
      "### 热爱生活",
      "",
    ].join("\n")
  );
  /* Round-trip: the new task is recognised under its board */
  const tasks = m.extractTasks(out, { path: "10-个人日记/2026/2026-12-26.md", qTags: QT });
  assert.deepEqual(
    tasks.map((t) => [t.text, t.board]),
    [["朗读", "个人提升支线"]]
  );
});

test("insertTaskIntoSection: empty new diary gets heading + board + task", () => {
  const out = m.insertTaskIntoSection("", "今天要完成的事", "- [ ] 剪片 #q1", "自媒体主线", {
    boards: ["自媒体主线", "热爱生活"],
  });
  assert.equal(
    out,
    ["## 今天要完成的事", "", "### 自媒体主线", "- [ ] 剪片 #q1", "", "### 热爱生活", ""].join("\n")
  );
});

test("date tokens and templates", () => {
  assert.equal(
    m.expandDate("10-个人日记/{{YYYY}}/{{YYYY-MM-DD}}.md", "2026-12-26"),
    "10-个人日记/2026/2026-12-26.md"
  );
  assert.equal(
    m.expandDate("{{date:YYYY年MM月DD日}}-{{MM}}", "2026-12-26"),
    "2026年12月26日-12"
  );
  assert.equal(
    m.renderTemplate("# {{date}}\n创建于 {{date:YYYY/MM/DD}}\n{{title}}\n", {
      date: "2026-12-26",
      title: "2026-12-26",
    }),
    "# 2026-12-26\n创建于 2026/12/26\n2026-12-26\n"
  );
});

test("diffDays handles month and year boundaries", () => {
  assert.equal(m.diffDays("2026-12-26", "2026-12-26"), 0);
  assert.equal(m.diffDays("2026-12-30", "2027-01-02"), 3);
  assert.equal(m.diffDays("2026-11-01", "2026-12-26"), 55);
});

test("pomodoro: clock formatting", () => {
  assert.equal(m.formatPomodoroClock(1500), "25:00");
  assert.equal(m.formatPomodoroClock(59), "00:59");
  assert.equal(m.formatPomodoroClock(0), "00:00");
  assert.equal(m.formatPomodoroClock(-5), "00:00");
  assert.equal(m.formatPomodoroClock(65.4), "01:05");
});

test("pomodoro: durations come from settings with sane fallbacks", () => {
  const s = { ...m.DEFAULT_SETTINGS };
  assert.equal(m.pomodoroMinutes(s, "focus"), 25);
  assert.equal(m.pomodoroMinutes(s, "short"), 5);
  assert.equal(m.pomodoroMinutes(s, "long"), 15);
  assert.equal(m.pomodoroDurationSeconds(s, "focus"), 1500);
  assert.equal(m.pomodoroMinutes({ ...s, pomodoroFocusMinutes: 40 }, "focus"), 40);
  assert.equal(m.pomodoroMinutes({ ...s, pomodoroFocusMinutes: 0 }, "focus"), 25);
  assert.equal(m.pomodoroMinutes({ ...s, pomodoroFocusMinutes: 999 }, "focus"), 180);
});

test("pomodoro: state normalizes on a fresh day", () => {
  const s = { ...m.DEFAULT_SETTINGS };
  const st = m.normalizePomodoroState(
    { mode: "focus", remaining: 900, running: false, endAt: 0, count: 4, date: "2026-12-31" },
    s,
    "2027-01-01",
    1000
  );
  assert.deepEqual(st, {
    mode: "focus",
    remaining: 900,
    running: false,
    endAt: 0,
    count: 0,
    date: "2027-01-01",
  });
});

test("pomodoro: stale running state and bad values can't wedge the timer", () => {
  const s = { ...m.DEFAULT_SETTINGS };
  const stale = m.normalizePomodoroState(
    { mode: "short", remaining: 100, running: true, endAt: 5000, count: 2, date: "2027-01-01" },
    s,
    "2027-01-01",
    10_000
  );
  assert.equal(stale.running, false);
  assert.equal(stale.endAt, 0);
  assert.equal(stale.remaining, 100);
  assert.equal(stale.count, 2);

  const live = m.normalizePomodoroState(
    { mode: "long", remaining: 100, running: true, endAt: 5000, count: 2, date: "2027-01-01" },
    s,
    "2027-01-01",
    4000
  );
  assert.equal(live.running, true);
  assert.equal(live.endAt, 5000);

  const broken = m.normalizePomodoroState(
    { mode: "nope", remaining: -3, running: false, endAt: 0, count: "x", date: "2027-01-01" },
    s,
    "2027-01-01"
  );
  assert.equal(broken.mode, "focus");
  assert.equal(broken.remaining, 1500);
  assert.equal(broken.count, 0);

  const over = m.normalizePomodoroState(
    { mode: "short", remaining: 9999, running: false, endAt: 0, count: 1, date: "2027-01-01" },
    s,
    "2027-01-01"
  );
  assert.equal(over.remaining, 300);
});
