"use strict";

/*
 * Eisenhower Matrix (Diary) — fork of oamadorr/eisenhower-matrix-obsidian v1.3.0
 * MIT License, see LICENSE and README.md.
 *
 * Data source: checkbox tasks (`- [ ] ...`) inside your diary notes
 * (default folder: 10-个人日记). A task joins a quadrant when its line carries
 * one of the quadrant tags (#q1–#q4 by default). The diary line is the single
 * source of truth; the plugin keeps no task store of its own and only ever
 * rewrites the one line you acted on.
 */

const {
  Plugin,
  ItemView,
  PluginSettingTab,
  Setting,
  Menu,
  Modal,
  Notice,
  MarkdownRenderer,
  Component,
  Keymap,
  Platform,
  TFile,
  normalizePath,
  setIcon,
} = require("obsidian");

const VIEW_TYPE = "eisenhower-matrix-view";

const DEFAULT_SETTINGS = {
  diaryFolder: "10-个人日记",
  excludeFolders: ["10-个人日记/模板"],
  qTags: {
    do: "#q1",
    schedule: "#q2",
    delegate: "#q3",
    eliminate: "#q4",
  },
  doneWithinDays: 7,
  newTaskHeading: "今天要完成的事",
  /* Board sections live as sub-headings under newTaskHeading in a diary */
  boards: ["自媒体主线", "个人提升支线", "热爱生活"],
  pomodoroFocusMinutes: 25,
  pomodoroShortMinutes: 5,
  pomodoroLongMinutes: 15,
  dailyNotePath: "10-个人日记/{{YYYY}}/{{YYYY-MM-DD}}.md",
  dailyTemplate: "",
};

/* ── Pomodoro: a standalone countdown, never tied to tasks ── */
const POMODORO_MODES = {
  focus: { label: "专注", title: "专注中", settingKey: "pomodoroFocusMinutes", minutes: 25 },
  short: { label: "短休", title: "短休中", settingKey: "pomodoroShortMinutes", minutes: 5 },
  long: { label: "长休", title: "长休中", settingKey: "pomodoroLongMinutes", minutes: 15 },
};
const POMODORO_MODE_ORDER = ["focus", "short", "long"];

function pomodoroMinutes(settings, mode) {
  const meta = POMODORO_MODES[mode] || POMODORO_MODES.focus;
  const raw = Number(settings ? settings[meta.settingKey] : NaN);
  if (!Number.isFinite(raw) || raw <= 0) return meta.minutes;
  return Math.min(180, Math.max(1, Math.round(raw)));
}

function pomodoroDurationSeconds(settings, mode) {
  return pomodoroMinutes(settings, mode) * 60;
}

function formatPomodoroClock(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/* Rebuild a sane timer state from whatever was saved on disk */
function normalizePomodoroState(saved, settings, today = localDate(), now = Date.now()) {
  const s = saved && typeof saved === "object" ? saved : {};
  const mode = POMODORO_MODES[s.mode] ? s.mode : "focus";
  const total = pomodoroDurationSeconds(settings, mode);
  let remaining = Number(s.remaining);
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > total) remaining = total;
  const endAt = Number(s.endAt) || 0;
  const running = !!s.running && endAt > now;
  const sameDay = s.date === today;
  const count = sameDay && Number.isFinite(Number(s.count)) ? Math.max(0, Math.floor(Number(s.count))) : 0;
  return { mode, remaining, running, endAt: running ? endAt : 0, count, date: today };
}

const QUADRANTS = [
  {
    id: "q1",
    cls: "q1",
    num: 1,
    lucide: "zap",
    axes: "紧急 · 重要",
    title: "立即做",
    subtitle: "紧急 + 重要",
    tag: "do",
  },
  {
    id: "q2",
    cls: "q2",
    num: 2,
    lucide: "calendar",
    axes: "不紧急 · 重要",
    title: "计划",
    subtitle: "重要 + 不紧急",
    tag: "schedule",
  },
  {
    id: "q3",
    cls: "q3",
    num: 3,
    lucide: "users",
    axes: "紧急 · 不重要",
    title: "委派",
    subtitle: "紧急 + 不重要",
    tag: "delegate",
  },
  {
    id: "q4",
    cls: "q4",
    num: 4,
    lucide: "archive-x",
    axes: "不紧急 · 不重要",
    title: "舍弃",
    subtitle: "不紧急 + 不重要",
    tag: "eliminate",
  },
];

/* Local calendar date (YYYY-MM-DD), offset by N days — never UTC */
function localDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/* Whole days between two local YYYY-MM-DD dates (to − from) */
function diffDays(from, to) {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

/* Strip the common indentation of sub-item lines so they render as a list */
function dedent(lines) {
  const indents = lines
    .filter((l) => l.trim())
    .map((l) => l.match(/^[ \t]*/)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join("\n");
}

/* "→ ⚡ Do Now" destination chip, colored by quadrant */
function renderPreview(el, q) {
  el.empty();
  el.className = `eisenhower-preview preview-${q.cls}`;
  el.createSpan({ text: "→" });
  setIcon(el.createSpan({ cls: "eisenhower-icon" }), q.lucide);
  el.createSpan({ text: q.title });
}

function getQuadrant(urgent, important) {
  if (urgent && important) return "do";
  if (!urgent && important) return "schedule";
  if (urgent && !important) return "delegate";
  return "eliminate";
}

/* ── Diary line model ──
 * The diary lines are the source of truth. Parsing understands only the
 * checkbox line itself; every other line (frontmatter, headings, notes,
 * sub-items) is left byte-for-byte untouched. Writing rewrites only the one
 * line the user acted on.
 *
 * Canonical task line:  - [ ] text #q2 👤 name 📅 YYYY-MM-DD
 */

class ConflictError extends Error {}

const TASK_LINE = /^- \[([ xX])\] (.+)$/;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSpaces(s) {
  return s.replace(/[ \t]{2,}/g, " ").trim();
}

/* Pull the first quadrant tag out of a body string */
function stripQuadrantTag(body, qTags) {
  let best = null;
  for (const q of Object.keys(qTags)) {
    const tag = qTags[q];
    if (!tag) continue;
    const re = new RegExp(`(^|\\s)${escapeRegExp(tag)}(?=\\s|$)`);
    const m = re.exec(body);
    if (!m) continue;
    if (!best || m.index < best.index) best = { q, m };
  }
  if (!best) return { q: null, body };
  const start = best.m.index + best.m[1].length;
  const end = start + qTags[best.q].length;
  return { q: best.q, body: `${body.slice(0, start)} ${body.slice(end)}` };
}

/* Parse everything after the checkbox: text, quadrant tag, date, person */
function parseTaskBody(body, qTags = DEFAULT_SETTINGS.qTags) {
  let working = ` ${body} `;
  let date = null;
  let person = null;

  const tagged = stripQuadrantTag(working, qTags);
  const q = tagged.q;
  working = tagged.body;

  const dateMatch = working.match(/📅\s*(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    date = dateMatch[1];
    working = working.replace(dateMatch[0], " ");
  }

  /* Person runs until 📅, another #tag, or the end of the line */
  const personMatch = working.match(/👤\s*(.+?)(?=\s+(?:#[^\s#]+|📅)|$)/);
  if (personMatch) {
    person = personMatch[1].trim() || null;
    working =
      working.slice(0, personMatch.index) +
      " " +
      working.slice(personMatch.index + personMatch[0].length);
  }

  return { text: normalizeSpaces(working), q, date, person };
}

function parseTaskLine(raw, qTags = DEFAULT_SETTINGS.qTags) {
  const m = TASK_LINE.exec(raw);
  if (!m) return null;
  const done = m[1] !== " ";
  return { done, ...parseTaskBody(m[2], qTags) };
}

function formatTaskLine(task, qTags = DEFAULT_SETTINGS.qTags) {
  let line = `- [${task.done ? "x" : " "}] ${task.text || ""}`;
  if (task.q && qTags[task.q]) line += ` ${qTags[task.q]}`;
  if (task.person) line += ` 👤 ${task.person}`;
  if (task.date) line += ` 📅 ${task.date}`;
  return line;
}

/* Checkbox flip only — the rest of the line stays byte-identical */
function lineSetDone(raw, done) {
  return raw.replace(/^- \[[ xX]\]/, done ? "- [x]" : "- [ ]");
}

function mutateTaskLine(raw, qTags, mutate) {
  const task = parseTaskLine(raw, qTags);
  if (!task) return raw;
  mutate(task);
  return formatTaskLine(task, qTags);
}

function lineSetQuadrant(raw, q, qTags) {
  return mutateTaskLine(raw, qTags, (t) => {
    t.q = q;
  });
}

function lineClearQuadrant(raw, qTags) {
  return mutateTaskLine(raw, qTags, (t) => {
    t.q = null;
  });
}

/* Move a task to another quadrant. Quadrant is a judgement, done is a fact:
 * moving never ticks a task off, and putting one in Eliminate clears any tick
 * (it is dropped, not completed). Due date and assignee stay as facts. */
function moveTaskLine(raw, toQuadrant, { qTags, date = null, person = null } = {}) {
  return mutateTaskLine(raw, qTags, (t) => {
    const wasEliminate = t.q === "eliminate";
    t.q = toQuadrant;
    /* Eliminate is never "done": entering or leaving it clears any tick
     * (including [x] #q4 lines left over from v0.2) */
    if (toQuadrant === "eliminate" || wasEliminate) t.done = false;
    if (date) t.date = date;
    if (person) t.person = person;
  });
}

function lineSetText(raw, text, qTags) {
  return mutateTaskLine(raw, qTags, (t) => {
    t.text = text;
  });
}

function lineSetDate(raw, date, qTags) {
  return mutateTaskLine(raw, qTags, (t) => {
    t.date = date || null;
  });
}

function lineSetPerson(raw, person, qTags) {
  return mutateTaskLine(raw, qTags, (t) => {
    t.person = person || null;
  });
}

/* Diary date from a YYYY-MM-DD.md filename, else "" */
function dayFromPath(path) {
  const base = String(path || "").split("/").pop() || "";
  const m = base.match(/^(\d{4}-\d{2}-\d{2})\.md$/);
  return m ? m[1] : "";
}

/* Heading text of a board section: drops an optional "1." / "一、" prefix */
function cleanBoardName(title) {
  return String(title || "")
    .replace(/^\s*(?:\d+[.、)）]|[一二三四五六七八九十]+[、.)])\s*/, "")
    .trim();
}

/* Every top-level `- [ ]` task in a note; indented lines are its sub-items.
 * A task's `board` is the sub-heading it sits under inside the tasks
 * section (e.g. ## 今天要完成的事 → ### 自媒体主线); otherwise null. */
function extractTasks(
  content,
  { path = "", qTags = DEFAULT_SETTINGS.qTags, heading = DEFAULT_SETTINGS.newTaskHeading } = {}
) {
  const sourceDate = dayFromPath(path);
  const lines = String(content || "").split(/\r?\n/);
  const tasks = [];
  let last = null;
  let sectionLevel = 0;
  let board = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const hm = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2];
      if (sectionLevel && level <= sectionLevel) {
        sectionLevel = 0;
        board = null;
      }
      if (heading && title === heading) {
        sectionLevel = level;
        board = null;
      } else if (sectionLevel && level > sectionLevel) {
        board = cleanBoardName(title);
      }
      last = null;
      continue;
    }

    const m = TASK_LINE.exec(line);
    if (m) {
      const parsed = parseTaskLine(line, qTags);
      last = {
        path,
        line: i,
        raw: line,
        sourceDate,
        done: parsed.done,
        text: parsed.text,
        q: parsed.q,
        date: parsed.date,
        person: parsed.person,
        board: sectionLevel ? board : null,
        children: [],
        uid: `${path}#${i}`,
      };
      tasks.push(last);
      continue;
    }
    if (last && /^[ \t]+\S/.test(line)) {
      last.children.push(line);
      continue;
    }
    last = null;
  }
  return tasks;
}

/* Group tagged tasks into four quadrants and order them for display */
function buildMatrix(tasks, { today = localDate(), doneWithinDays = DEFAULT_SETTINGS.doneWithinDays } = {}) {
  const data = { do: [], schedule: [], delegate: [], eliminate: [] };
  for (const t of tasks || []) {
    if (!t.q || !data[t.q]) continue;
    if (t.done && t.q !== "eliminate") {
      if (doneWithinDays < 0) continue;
      if (!t.sourceDate || !today) continue;
      if (diffDays(t.sourceDate, today) > doneWithinDays) continue;
    }
    data[t.q].push(t);
  }
  const noDate = "9999-99-99";
  for (const key of Object.keys(data)) {
    data[key].sort((a, b) => {
      const d = (a.date || noDate).localeCompare(b.date || noDate);
      if (d !== 0) return d;
      const s = (b.sourceDate || "").localeCompare(a.sourceDate || "");
      if (s !== 0) return s;
      if (a.path !== b.path) return a.path.localeCompare(b.path);
      return a.line - b.line;
    });
  }
  return data;
}

/* Locate the exact task line in the file's current content and rewrite just
 * that line. Prefers the original line number when the line still matches
 * there, falls back to a unique raw-line match. Throws ConflictError when the
 * line moved, vanished, or became ambiguous — the caller writes nothing. */
function locateTaskLine(lines, target) {
  if (Number.isInteger(target.line) && lines[target.line] === target.raw) {
    return target.line;
  }
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === target.raw) hits.push(i);
  }
  return hits.length === 1 ? hits[0] : -1;
}

function replaceTaskLine(content, target, transform) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const idx = locateTaskLine(lines, target);
  if (idx < 0) throw new ConflictError();

  const next = transform(lines[idx]);
  if (next === lines[idx]) return { content, changed: false, line: idx };
  lines[idx] = next;
  return { content: lines.join(eol), changed: true, line: idx };
}

/* Delete a task line together with its indented sub-items. Same conflict
 * rules as replaceTaskLine: moved / missing / ambiguous line writes nothing. */
function deleteTaskLine(content, target) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const idx = locateTaskLine(lines, target);
  if (idx < 0) throw new ConflictError();

  let end = idx + 1;
  while (end < lines.length && /^[ \t]+\S/.test(lines[end])) end++;
  lines.splice(idx, end - idx);
  /* Do not leave a doubled blank line where the task used to be */
  if (
    idx > 0 &&
    lines[idx - 1] === "" &&
    (idx >= lines.length || lines[idx] === "")
  ) {
    lines.splice(idx - 1, 1);
  }
  return { content: lines.join(eol), changed: true, line: idx };
}

/* Insert a task line into a board subsection (after that subsection's last
 * task). Creates the subsection at the end of the tasks section if missing. */
function insertIntoBoardSection(lines, headingIdx, level, end, board, taskLine, eol) {
  let boardIdx = -1;
  let boardLevel = 0;
  for (let i = headingIdx + 1; i < end; i++) {
    const hm = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (hm && hm[1].length > level && cleanBoardName(hm[2]) === board) {
      boardIdx = i;
      boardLevel = hm[1].length;
      break;
    }
  }

  if (boardIdx >= 0) {
    let subEnd = end;
    for (let i = boardIdx + 1; i < end; i++) {
      const hm = lines[i].match(/^(#{1,6})\s+/);
      if (hm && hm[1].length <= boardLevel) {
        subEnd = i;
        break;
      }
    }
    let lastTaskIdx = -1;
    for (let i = boardIdx + 1; i < subEnd; i++) {
      if (TASK_LINE.test(lines[i])) lastTaskIdx = i;
    }
    let insertAt;
    if (lastTaskIdx >= 0) {
      insertAt = lastTaskIdx + 1;
      while (insertAt < subEnd && /^[ \t]+\S/.test(lines[insertAt])) insertAt++;
    } else {
      insertAt = boardIdx + 1;
    }
    lines.splice(insertAt, 0, taskLine);
    return lines.join(eol);
  }

  /* No such subsection yet: append one at the end of the tasks section */
  let insertAt = end;
  while (insertAt - 1 > headingIdx && lines[insertAt - 1].trim() === "") insertAt--;
  const subLevel = Math.min(level + 1, 6);
  const pieces = [];
  if (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() !== "") pieces.push("");
  pieces.push(`${"#".repeat(subLevel)} ${board}`, taskLine);
  if (insertAt < lines.length && /^#{1,6}\s/.test(lines[insertAt])) pieces.push("");
  lines.splice(insertAt, 0, ...pieces);
  return lines.join(eol);
}

/* Default diary skeleton built from settings (no template needed):
 *   ## 今天要完成的事
 *
 *   ### 板块一
 *
 *   ### 板块二
 * Missing subsections are added on demand by insertIntoBoardSection. */
function buildDiarySkeleton(heading, boards = [], headingLevel = 2) {
  const name = String(heading || "").trim();
  if (!name) return "";
  const level = Math.min(Math.max(Number(headingLevel) || 2, 1), 6);
  const lines = [`${"#".repeat(level)} ${name}`];
  for (const b of boards || []) {
    const board = String(b || "").trim();
    if (!board) continue;
    lines.push("", `${"#".repeat(Math.min(level + 1, 6))} ${board}`);
  }
  return `${lines.join("\n")}\n`;
}

/* Add a task line under a heading (after its last task) or at the end.
 * With `board`, it goes under that board subsection inside the section.
 * When the heading itself is missing (blank diary / note without the section),
 * the tasks section is created from `opts.boards` first, so the note never
 * depends on having been created from a template. */
function insertTaskIntoSection(content, heading, taskLine, board = null, opts = {}) {
  const { boards = [], headingLevel = 2 } = opts || {};
  const text = String(content || "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);

  let headingIdx = -1;
  if (heading) {
    const hre = new RegExp(`^#{1,6}\\s+${escapeRegExp(heading)}\\s*$`);
    headingIdx = lines.findIndex((l) => hre.test(l));
  }

  let createdHeading = false;
  if (heading && headingIdx < 0) {
    const level = Math.min(Math.max(Number(headingLevel) || 2, 1), 6);
    const list = Array.isArray(boards) && boards.length ? boards : board ? [board] : [];
    const skeleton = buildDiarySkeleton(heading, list, level).split("\n");
    while (skeleton.length && skeleton[skeleton.length - 1] === "") skeleton.pop();
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    if (lines.length) lines.push("");
    lines.push(...skeleton);
    headingIdx = lines.length - skeleton.length;
    createdHeading = true;
  }

  if (headingIdx >= 0) {
    const level = (lines[headingIdx].match(/^#+/) || [""])[0].length;
    let end = lines.length;
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const hm = lines[i].match(/^(#{1,6})\s+/);
      if (hm && hm[1].length <= level) {
        end = i;
        break;
      }
    }
    if (board) {
      const out = insertIntoBoardSection(lines, headingIdx, level, end, board, taskLine, eol);
      return createdHeading ? `${out}${eol}` : out;
    }
    let lastTaskIdx = -1;
    for (let i = headingIdx + 1; i < end; i++) {
      if (TASK_LINE.test(lines[i])) lastTaskIdx = i;
    }
    let insertAt;
    if (lastTaskIdx >= 0) {
      insertAt = lastTaskIdx + 1;
      while (insertAt < end && /^[ \t]+\S/.test(lines[insertAt])) insertAt++;
    } else {
      /* Empty section: sit right under the heading (or after its prose),
       * keeping a trailing blank line before the next heading */
      insertAt = end;
      while (insertAt - 1 > headingIdx && lines[insertAt - 1].trim() === "") insertAt--;
    }
    lines.splice(insertAt, 0, taskLine);
    return createdHeading ? `${lines.join(eol)}${eol}` : lines.join(eol);
  }

  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return `${taskLine}${eol}`;
  if (!/^[ \t]*$/.test(lines[lines.length - 1])) lines.push("");
  lines.push(taskLine);
  return `${lines.join(eol)}${eol}`;
}

/* Expand date tokens: {{YYYY}}, {{MM}}, {{DD}}, {{YYYY-MM-DD}}, {{date}}, {{date:FORMAT}} */
function expandDate(pattern, dateStr) {
  const [y, m, d] = String(dateStr).split("-");
  const fill = (fmt) => fmt.replace(/YYYY/g, y).replace(/MM/g, m).replace(/DD/g, d);
  return String(pattern)
    .replace(/\{\{\s*date(?::([^}]+))?\s*\}\}/g, (_, fmt) => (fmt ? fill(fmt.trim()) : dateStr))
    .replace(/\{\{\s*(YYYY-MM-DD|YYYY|MM|DD)\s*\}\}/g, (_, tok) => fill(tok));
}

/* Fill a daily note template: {{title}} plus the date tokens above */
function renderTemplate(template, { date, title = "" }) {
  const withTitle = String(template || "").replace(/\{\{\s*title\s*\}\}/g, title);
  return expandDate(withTitle, date);
}

/* ── Modals (ported from upstream, diary wording) ── */

class MoveTaskModal extends Modal {
  constructor(app, targetQuadrant, onConfirm, plugin) {
    super(app);
    this.targetQuadrant = targetQuadrant;
    this.onConfirm = onConfirm;
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("eisenhower-modal");

    if (this.targetQuadrant === "schedule") {
      contentEl.createEl("h3", { text: "计划日期" });
      contentEl.createEl("p", {
        text: "为这条任务选择截止日期。",
        cls: "eisenhower-modal-desc",
      });

      /* Quick date buttons */
      const quickDatesRow = contentEl.createDiv({ cls: "eisenhower-modal-quick-dates" });
      const quickDates = [
        { label: "明天", value: localDate(1) },
        { label: "+7 天", value: localDate(7) },
        { label: "+30 天", value: localDate(30) },
      ];

      const today = localDate();
      const dateInput = contentEl.createEl("input", {
        attr: { type: "date", min: today },
        cls: "eisenhower-modal-input",
      });

      const errorEl = contentEl.createDiv({ cls: "eisenhower-modal-error hidden" });

      for (const qd of quickDates) {
        const qBtn = quickDatesRow.createEl("button", { text: qd.label });
        qBtn.addEventListener("click", () => {
          dateInput.value = qd.value;
          dateInput.classList.remove("input-error");
          errorEl.classList.add("hidden");
        });
      }

      const btnRow = contentEl.createDiv({ cls: "eisenhower-modal-actions" });
      const cancelBtn = btnRow.createEl("button", {
        text: "取消",
        cls: "eisenhower-modal-cancel",
      });
      const btn = btnRow.createEl("button", {
        text: "确定",
        cls: "eisenhower-add-btn eisenhower-modal-btn",
      });

      setTimeout(() => dateInput.focus(), 50);

      const submit = () => {
        const date = dateInput.value;
        if (!date) {
          dateInput.classList.add("input-error");
          errorEl.textContent = "请选择日期。";
          errorEl.classList.remove("hidden");
          return;
        }
        if (date < today) {
          dateInput.classList.add("input-error");
          errorEl.textContent = "日期不能早于今天。";
          errorEl.classList.remove("hidden");
          return;
        }
        this.onConfirm({ date });
        this.close();
      };
      dateInput.addEventListener("input", () => {
        dateInput.classList.remove("input-error");
        errorEl.classList.add("hidden");
      });
      btn.addEventListener("click", submit);
      cancelBtn.addEventListener("click", () => this.close());
      dateInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submit();
      });
    } else if (this.targetQuadrant === "delegate") {
      contentEl.createEl("h3", { text: "负责人" });
      contentEl.createEl("p", {
        text: "填写负责这条任务的人。",
        cls: "eisenhower-modal-desc",
      });

      const personInput = contentEl.createEl("input", {
        attr: { type: "text", placeholder: "负责人姓名…" },
        cls: "eisenhower-modal-input",
      });

      /* Autocomplete suggestions from existing tasks */
      const suggestionsRow = contentEl.createDiv({ cls: "eisenhower-modal-suggestions" });
      const errorEl = contentEl.createDiv({ cls: "eisenhower-modal-error hidden" });

      if (this.plugin) {
        this.plugin.loadMatrix().then((data) => {
          const persons = new Set();
          for (const key of Object.keys(data)) {
            for (const t of data[key]) {
              if (t.person) persons.add(t.person);
            }
          }
          for (const name of persons) {
            const chip = suggestionsRow.createEl("button", {
              text: name,
              cls: "eisenhower-suggestion-chip",
            });
            chip.addEventListener("click", () => {
              personInput.value = name;
              personInput.classList.remove("input-error");
              errorEl.classList.add("hidden");
            });
          }
        });
      }

      const btnRow = contentEl.createDiv({ cls: "eisenhower-modal-actions" });
      const cancelBtn = btnRow.createEl("button", {
        text: "取消",
        cls: "eisenhower-modal-cancel",
      });
      const btn = btnRow.createEl("button", {
        text: "确定",
        cls: "eisenhower-add-btn eisenhower-modal-btn",
      });

      setTimeout(() => personInput.focus(), 50);

      const submit = () => {
        const person = personInput.value.trim();
        if (!person) {
          personInput.classList.add("input-error");
          errorEl.textContent = "请填写负责人姓名。";
          errorEl.classList.remove("hidden");
          return;
        }
        this.onConfirm({ person });
        this.close();
      };
      personInput.addEventListener("input", () => {
        personInput.classList.remove("input-error");
        errorEl.classList.add("hidden");
      });
      btn.addEventListener("click", submit);
      cancelBtn.addEventListener("click", () => this.close());
      personInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submit();
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ── Quick capture: add a task from anywhere (lands in today's diary) ── */

class QuickAddModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.isUrgent = false;
    this.isImportant = false;
    this.boardSelect = null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("eisenhower-modal", "eisenhower-quick-add");
    contentEl.createEl("h3", { text: "添加任务到今天的日记" });

    const input = contentEl.createEl("input", {
      attr: { type: "text", placeholder: "输入任务内容…" },
      cls: "eisenhower-modal-input",
    });

    const boards = this.plugin.settings.boards || [];
    if (boards.length) {
      this.boardSelect = contentEl.createEl("select", {
        cls: "eisenhower-modal-input eisenhower-board-select",
        attr: { "aria-label": "板块" },
      });
      for (const b of boards) {
        this.boardSelect.createEl("option", { text: b, value: b });
      }
    }

    const toggleRow = contentEl.createDiv({ cls: "eisenhower-toggle-row" });
    const makeToggle = (label, kind, hint) => {
      const el = toggleRow.createEl("label", {
        cls: "eisenhower-toggle",
        attr: { title: hint },
      });
      const cb = el.createEl("input", { attr: { type: "checkbox" } });
      const slider = el.createSpan({ cls: "toggle-slider" });
      el.createSpan({ text: label, cls: "toggle-label" });
      const set = (on) => {
        cb.checked = on;
        slider.className = `toggle-slider ${on ? `active ${kind}` : ""}`;
      };
      cb.addEventListener("change", () => {
        set(cb.checked);
        if (kind === "urgent") this.isUrgent = cb.checked;
        else this.isImportant = cb.checked;
        update();
      });
      return set;
    };
    const setUrgent = makeToggle("紧急", "urgent", "Alt+U");
    const setImportant = makeToggle("重要", "important", "Alt+I");
    const previewEl = toggleRow.createSpan({ cls: "eisenhower-preview" });

    contentEl.createDiv({
      cls: "eisenhower-modal-desc eisenhower-quick-hint",
      text: "Alt+1–4 选象限 · Alt+U / Alt+I 切换 · Enter 添加",
    });

    /* Schedule: date */
    const dateWrap = contentEl.createDiv({ cls: "hidden" });
    const quickDatesRow = dateWrap.createDiv({ cls: "eisenhower-modal-quick-dates" });
    const dateInput = dateWrap.createEl("input", {
      attr: { type: "date", min: localDate() },
      cls: "eisenhower-modal-input",
    });
    for (const qd of [
      { label: "明天", value: localDate(1) },
      { label: "+7 天", value: localDate(7) },
      { label: "+30 天", value: localDate(30) },
    ]) {
      const b = quickDatesRow.createEl("button", { text: qd.label });
      b.addEventListener("click", () => {
        dateInput.value = qd.value;
        clearError();
      });
    }

    /* Delegate: assignee */
    const personWrap = contentEl.createDiv({ cls: "hidden" });
    const personInput = personWrap.createEl("input", {
      attr: { type: "text", placeholder: "负责人姓名…" },
      cls: "eisenhower-modal-input",
    });
    const suggestionsRow = personWrap.createDiv({ cls: "eisenhower-modal-suggestions" });
    this.plugin.loadMatrix().then((data) => {
      const persons = new Set();
      for (const key of Object.keys(data)) {
        for (const t of data[key]) if (t.person) persons.add(t.person);
      }
      for (const name of persons) {
        const chip = suggestionsRow.createEl("button", {
          text: name,
          cls: "eisenhower-suggestion-chip",
        });
        chip.addEventListener("click", () => {
          personInput.value = name;
          clearError();
        });
      }
    });

    const errorEl = contentEl.createDiv({ cls: "eisenhower-modal-error hidden" });
    const showError = (msg, field) => {
      errorEl.textContent = msg;
      errorEl.classList.remove("hidden");
      field.classList.add("input-error");
      field.focus();
    };
    const clearError = () => {
      errorEl.classList.add("hidden");
      dateInput.classList.remove("input-error");
      personInput.classList.remove("input-error");
    };

    const btnRow = contentEl.createDiv({ cls: "eisenhower-modal-actions" });
    const cancelBtn = btnRow.createEl("button", {
      text: "取消",
      cls: "eisenhower-modal-cancel",
    });
    const addBtn = btnRow.createEl("button", {
      text: "添加",
      cls: "eisenhower-add-btn eisenhower-modal-btn",
    });

    const update = () => {
      const tag = getQuadrant(this.isUrgent, this.isImportant);
      const q = QUADRANTS.find((x) => x.tag === tag);
      renderPreview(previewEl, q);
      dateWrap.classList.toggle("hidden", tag !== "schedule");
      personWrap.classList.toggle("hidden", tag !== "delegate");
      clearError();
    };
    const pick = (urgent, important) => {
      this.isUrgent = urgent;
      this.isImportant = important;
      setUrgent(urgent);
      setImportant(important);
      update();
    };
    update();

    const submit = async () => {
      const text = input.value.trim();
      if (!text) return;
      const quadrant = getQuadrant(this.isUrgent, this.isImportant);
      const meta = {};
      if (this.boardSelect && this.boardSelect.value) meta.board = this.boardSelect.value;
      if (quadrant === "schedule") {
        const date = dateInput.value;
        if (!date) return showError("请选择日期。", dateInput);
        if (date < localDate()) return showError("日期不能早于今天。", dateInput);
        meta.date = date;
      }
      if (quadrant === "delegate") {
        const person = personInput.value.trim();
        if (!person) return showError("请填写负责人姓名。", personInput);
        meta.person = person;
      }
      await this.plugin.addTask(quadrant, text, false, meta);
      const q = QUADRANTS.find((x) => x.tag === quadrant);
      new Notice(`已添加到「${q.title}」— 今天的日记`);
      this.close();
    };

    /* Keyboard: Alt+1..4 quadrant (in matrix order), Alt+U/I toggles, Enter adds */
    const byDigit = {
      Digit1: [true, true],
      Digit2: [false, true],
      Digit3: [true, false],
      Digit4: [false, false],
    };
    contentEl.addEventListener("keydown", (e) => {
      if (e.altKey && byDigit[e.code]) {
        e.preventDefault();
        pick(...byDigit[e.code]);
      } else if (e.altKey && e.code === "KeyU") {
        e.preventDefault();
        pick(!this.isUrgent, this.isImportant);
      } else if (e.altKey && e.code === "KeyI") {
        e.preventDefault();
        pick(this.isUrgent, !this.isImportant);
      } else if (e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT") {
        e.preventDefault();
        submit();
      }
    });
    input.addEventListener("input", clearError);
    dateInput.addEventListener("input", clearError);
    personInput.addEventListener("input", clearError);
    addBtn.addEventListener("click", submit);
    cancelBtn.addEventListener("click", () => this.close());

    setTimeout(() => input.focus(), 50);
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ── Matrix view ── */

class EisenhowerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.isUrgent = false;
    this.isImportant = false;
    this.hideCompleted = false;
    this.boardFilters = [];
    /* UI state that survives re-renders (live reload) */
    this.draft = { text: "", date: "", person: "", board: "" };
    this.expanded = new Set();
    this.editing = false;
    this.pendingRefresh = false;
    this.renderSeq = 0;
    this.refreshTimer = null;
    this.mdComponent = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "四象限";
  }

  getIcon() {
    return "layout-grid";
  }

  async onOpen() {
    await this.render();
    this.pomodoroTicker = window.setInterval(() => this.tickPomodoro(), 250);
  }

  async onClose() {
    window.clearInterval(this.pomodoroTicker);
    this.pomoRefs = null;
    window.clearTimeout(this.refreshTimer);
    if (this.mdComponent) this.mdComponent.unload();
  }

  /* A diary note changed (our own write, another tab, sync): re-read.
   * An inline edit in progress is never interrupted; it renders on finish. */
  requestRefresh() {
    if (this.editing) {
      this.pendingRefresh = true;
      return;
    }
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => this.render(), 150);
  }

  finishEditing() {
    this.editing = false;
    this.pendingRefresh = false;
    this.render();
  }

  clearDropHighlights() {
    const quadrants = this.containerEl.querySelectorAll(".eisenhower-quadrant");
    quadrants.forEach((el) => el.classList.remove("quadrant-dragover"));
  }

  /* ── Pomodoro: a standalone countdown; state lives on the plugin ── */
  buildPomodoro() {
    const root = createDiv({ cls: "eisenhower-pomodoro" });
    const head = root.createDiv({ cls: "pomo-head" });
    const title = head.createSpan({ cls: "pomo-title" });
    title.createSpan({ cls: "pomo-dot" });
    const titleText = title.createSpan({ text: "番茄钟" });
    head.createDiv({ cls: "pomo-head-spacer" });
    const today = head.createSpan({ cls: "pomo-today", text: "今日 0" });
    const resetBtn = head.createEl("button", {
      cls: "pomo-reset",
      attr: { type: "button", "aria-label": "重置番茄钟", title: "重置" },
    });
    setIcon(resetBtn, "rotate-ccw");

    const main = root.createDiv({ cls: "pomo-main" });
    const time = main.createSpan({ cls: "pomo-time", text: "25:00" });
    const startBtn = main.createEl("button", {
      cls: "pomo-start",
      attr: { type: "button", "aria-label": "开始", title: "开始" },
    });

    const modes = root.createDiv({ cls: "pomo-modes" });
    const modeBtns = {};
    for (const mode of POMODORO_MODE_ORDER) {
      const btn = modes.createEl("button", {
        cls: "pomo-mode-btn",
        text: POMODORO_MODES[mode].label,
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => this.setPomodoroMode(mode));
      modeBtns[mode] = btn;
    }
    const progress = root.createDiv({ cls: "pomo-progress" });

    startBtn.addEventListener("click", () => this.togglePomodoro());
    resetBtn.addEventListener("click", () => this.resetPomodoro());

    this.pomoRefs = {
      root,
      titleText,
      today,
      time,
      startBtn,
      modeBtns,
      progress,
      shownClock: "",
      shownRunning: null,
      shownMode: null,
    };
    this.updatePomodoroUI();
    return root;
  }

  updatePomodoroUI() {
    const refs = this.pomoRefs;
    if (!refs) return;
    const p = this.plugin.pomodoro;
    const total = pomodoroDurationSeconds(this.plugin.settings, p.mode);
    const remaining = p.running
      ? Math.max(0, Math.ceil((p.endAt - Date.now()) / 1000))
      : Math.max(0, p.remaining);

    refs.root.classList.toggle("is-running", !!p.running);
    refs.root.classList.toggle("is-rest", p.mode !== "focus");
    refs.titleText.textContent = p.running ? POMODORO_MODES[p.mode].title : "番茄钟";
    refs.today.textContent = `今日 ${p.count}`;

    const clock = formatPomodoroClock(remaining);
    if (refs.shownClock !== clock) {
      refs.shownClock = clock;
      refs.time.textContent = clock;
    }
    if (refs.shownRunning !== p.running) {
      refs.shownRunning = p.running;
      setIcon(refs.startBtn, p.running ? "pause" : "play");
      const label = p.running ? "暂停" : "开始";
      refs.startBtn.setAttribute("aria-label", label);
      refs.startBtn.setAttribute("title", label);
    }
    if (refs.shownMode !== p.mode) {
      refs.shownMode = p.mode;
      for (const mode of POMODORO_MODE_ORDER) {
        refs.modeBtns[mode].classList.toggle("is-active", mode === p.mode);
      }
    }
    const pct = total > 0 ? Math.min(100, Math.max(0, (1 - remaining / total) * 100)) : 0;
    refs.progress.style.width = `${pct.toFixed(1)}%`;
  }

  tickPomodoro() {
    if (!this.pomoRefs) return;
    const p = this.plugin.pomodoro;
    const today = localDate();
    if (p.date !== today) {
      p.date = today;
      p.count = 0;
      this.plugin.saveSettings().catch(() => {});
    }
    if (p.running && Date.now() >= p.endAt) {
      this.completePomodoro();
      return;
    }
    this.updatePomodoroUI();
  }

  async togglePomodoro() {
    const p = this.plugin.pomodoro;
    const now = Date.now();
    if (p.running) {
      p.remaining = Math.max(0, Math.ceil((p.endAt - now) / 1000));
      p.running = false;
      p.endAt = 0;
    } else {
      const total = pomodoroDurationSeconds(this.plugin.settings, p.mode);
      if (!Number.isFinite(p.remaining) || p.remaining <= 0 || p.remaining > total) {
        p.remaining = total;
      }
      p.running = true;
      p.endAt = now + p.remaining * 1000;
    }
    await this.plugin.saveSettings();
    this.updatePomodoroUI();
  }

  async resetPomodoro() {
    const p = this.plugin.pomodoro;
    p.running = false;
    p.endAt = 0;
    p.remaining = pomodoroDurationSeconds(this.plugin.settings, p.mode);
    await this.plugin.saveSettings();
    this.updatePomodoroUI();
  }

  async setPomodoroMode(mode) {
    if (!POMODORO_MODES[mode]) return;
    const p = this.plugin.pomodoro;
    if (p.mode === mode && !p.running) return;
    p.mode = mode;
    p.running = false;
    p.endAt = 0;
    p.remaining = pomodoroDurationSeconds(this.plugin.settings, mode);
    await this.plugin.saveSettings();
    this.updatePomodoroUI();
  }

  completePomodoro() {
    const p = this.plugin.pomodoro;
    const finished = p.mode;
    p.running = false;
    p.endAt = 0;
    let message;
    if (finished === "focus") {
      p.count = (Number(p.count) || 0) + 1;
      p.mode = "short";
      p.remaining = pomodoroDurationSeconds(this.plugin.settings, "short");
      message = `专注完成 · 今日第 ${p.count} 个，休息一下`;
    } else {
      p.mode = "focus";
      p.remaining = pomodoroDurationSeconds(this.plugin.settings, "focus");
      message = "休息结束，回来继续专注吧";
    }
    new Notice(message, 5000);
    this.playPomodoroChime(finished !== "focus");
    this.plugin.saveSettings().catch(() => {});
    this.updatePomodoroUI();
  }

  /* Short synthesized chime (no asset files); silently skipped if audio is unavailable */
  playPomodoroChime(isRest) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      const notes = isRest ? [523.25, 659.25] : [659.25, 880, 1046.5];
      const start = ctx.currentTime + 0.02;
      notes.forEach((freq, i) => {
        const t = start + i * 0.16;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.5);
      });
      window.setTimeout(() => ctx.close().catch(() => {}), 1600);
    } catch (err) {
      /* audio is a nice-to-have; never break the countdown */
    }
  }

  promptAndMoveTask(task, toQuadrant) {
    const move = async (meta) => {
      await this.plugin.moveTask(task, toQuadrant, meta);
      await this.render();
    };
    if (toQuadrant === "schedule" || toQuadrant === "delegate") {
      new MoveTaskModal(this.app, toQuadrant, move, this.plugin).open();
    } else {
      move();
    }
  }

  async render() {
    const seq = ++this.renderSeq;
    const data = await this.plugin.loadMatrix();
    if (seq !== this.renderSeq) return;
    const boards = this.plugin.settings.boards || [];
    if (!this.draft.board || !boards.includes(this.draft.board)) {
      this.draft.board = boards[0] || "";
    }

    const container = this.containerEl.children[1];
    const hadFocus = this.inputEl && document.activeElement === this.inputEl;
    container.empty();
    if (this.mdComponent) this.removeChild(this.mdComponent);
    this.mdComponent = this.addChild(new Component());

    const wrap = container.createDiv({ cls: "eisenhower-container" });

    /* ── Input area + Pomodoro share the top row ── */
    const topRow = wrap.createDiv({ cls: "eisenhower-top-row" });
    const inputArea = topRow.createDiv({ cls: "eisenhower-input-area" });

    const inputRow = inputArea.createDiv({ cls: "eisenhower-input-row" });
    const input = inputRow.createEl("input", {
      attr: { type: "text", placeholder: "输入任务内容…" },
      cls: "eisenhower-input",
    });
    this.inputEl = input;
    input.value = this.draft.text;
    input.addEventListener("input", () => (this.draft.text = input.value));

    const extrasRow = inputArea.createDiv({ cls: "eisenhower-extras-row" });
    const today = localDate();
    this.dateInput = extrasRow.createEl("input", {
      attr: { type: "date", min: today },
      cls: "eisenhower-date-input hidden",
    });
    this.dateInput.value = this.draft.date;
    this.dateInput.addEventListener("input", () => {
      this.draft.date = this.dateInput.value;
      this.dateInput.classList.remove("input-error");
      if (this.dateError) this.dateError.classList.add("hidden");
    });

    /* Quick date buttons in main form */
    this.dateQuickBtns = extrasRow.createDiv({ cls: "eisenhower-modal-quick-dates hidden" });
    const mainQuickDates = [
      { label: "明天", value: localDate(1) },
      { label: "+7 天", value: localDate(7) },
      { label: "+30 天", value: localDate(30) },
    ];
    for (const qd of mainQuickDates) {
      const qBtn = this.dateQuickBtns.createEl("button", { text: qd.label });
      qBtn.addEventListener("click", () => {
        this.dateInput.value = qd.value;
        this.draft.date = qd.value;
        this.dateInput.classList.remove("input-error");
        if (this.dateError) this.dateError.classList.add("hidden");
      });
    }

    this.dateError = extrasRow.createDiv({ cls: "eisenhower-modal-error hidden" });

    this.delegateInput = extrasRow.createEl("input", {
      attr: { type: "text", placeholder: "负责人…" },
      cls: "eisenhower-delegate-input hidden",
    });
    this.delegateInput.value = this.draft.person;
    this.delegateInput.addEventListener("input", () => {
      this.draft.person = this.delegateInput.value;
      this.delegateInput.classList.remove("input-error");
      if (this.delegateError) this.delegateError.classList.add("hidden");
    });

    this.delegateError = extrasRow.createDiv({ cls: "eisenhower-modal-error hidden" });

    /* Autocomplete for delegate input in main form */
    this.delegateSuggestions = extrasRow.createDiv({ cls: "eisenhower-modal-suggestions hidden" });
    const persons = new Set();
    for (const key of Object.keys(data)) {
      for (const t of data[key]) {
        if (t.person) persons.add(t.person);
      }
    }
    for (const name of persons) {
      const chip = this.delegateSuggestions.createEl("button", {
        text: name,
        cls: "eisenhower-suggestion-chip",
      });
      chip.addEventListener("click", () => {
        this.delegateInput.value = name;
        this.draft.person = name;
        this.delegateInput.classList.remove("input-error");
        if (this.delegateError) this.delegateError.classList.add("hidden");
      });
    }

    const addBtn = inputRow.createEl("button", {
      text: "添加",
      cls: "eisenhower-add-btn",
    });

    const toggleRow = inputArea.createDiv({ cls: "eisenhower-toggle-row" });

    const urgentLabel = toggleRow.createEl("label", {
      cls: "eisenhower-toggle",
    });
    const urgentCb = urgentLabel.createEl("input", {
      attr: { type: "checkbox" },
    });
    urgentCb.checked = this.isUrgent;
    const urgentSlider = urgentLabel.createSpan({
      cls: `toggle-slider ${this.isUrgent ? "active urgent" : ""}`,
    });
    urgentLabel.createSpan({ text: "紧急", cls: "toggle-label" });

    urgentCb.addEventListener("change", () => {
      this.isUrgent = urgentCb.checked;
      urgentSlider.className = `toggle-slider ${this.isUrgent ? "active urgent" : ""}`;
      this.updatePreview(previewEl);
      this.updateExtras();
    });

    const importantLabel = toggleRow.createEl("label", {
      cls: "eisenhower-toggle",
    });
    const importantCb = importantLabel.createEl("input", {
      attr: { type: "checkbox" },
    });
    importantCb.checked = this.isImportant;
    const importantSlider = importantLabel.createSpan({
      cls: `toggle-slider ${this.isImportant ? "active important" : ""}`,
    });
    importantLabel.createSpan({ text: "重要", cls: "toggle-label" });

    importantCb.addEventListener("change", () => {
      this.isImportant = importantCb.checked;
      importantSlider.className = `toggle-slider ${this.isImportant ? "active important" : ""}`;
      this.updatePreview(previewEl);
      this.updateExtras();
    });

    /* Board picker: a themed pill on the second row (right of the toggles)
     * that opens a menu, instead of a raw native <select>. */
    this.boardPicker = null;
    if (boards.length) {
      const picker = toggleRow.createEl("button", {
        cls: "eisenhower-board-picker",
        attr: {
          type: "button",
          "aria-label": "新任务归属板块",
          "aria-haspopup": "menu",
          title: "选择新任务归属的板块",
        },
      });
      this.boardPicker = picker;
      const renderPicker = () => {
        const cur = boards.includes(this.draft.board) ? this.draft.board : boards[0] || "";
        const idx = boards.indexOf(cur);
        picker.empty();
        picker.createSpan({ cls: "eisenhower-board-picker-prefix", text: "板块" });
        picker.createSpan({
          cls: `eisenhower-board-dot board-tone-${idx >= 0 ? idx % 6 : "other"}`,
        });
        picker.createSpan({ cls: "eisenhower-board-picker-label", text: cur });
        const chevron = picker.createSpan({ cls: "eisenhower-board-picker-chevron" });
        setIcon(chevron, "chevron-down");
      };
      renderPicker();
      picker.addEventListener("click", (e) => {
        e.stopPropagation();
        const menu = new Menu();
        boards.forEach((b) => {
          menu.addItem((item) => {
            item.setTitle(b);
            item.setChecked(b === this.draft.board);
            item.onClick(() => {
              this.draft.board = b;
              renderPicker();
              if (this.boardPicker) this.boardPicker.focus();
            });
          });
        });
        const rect = picker.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
      });
    }

    const previewEl = toggleRow.createSpan({ cls: "eisenhower-preview" });
    this.updatePreview(previewEl);
    this.updateExtras();

    const hideLabel = this.hideCompleted ? "显示已完成" : "隐藏已完成";
    const toggleBtn = toggleRow.createEl("button", {
      cls: `eisenhower-hide-toggle clickable-icon ${this.hideCompleted ? "is-active" : ""}`,
      attr: { "aria-label": hideLabel, title: hideLabel },
    });
    setIcon(toggleBtn, this.hideCompleted ? "eye-off" : "eye");
    toggleBtn.addEventListener("click", () => {
      this.hideCompleted = !this.hideCompleted;
      this.render();
    });

    this.pomoRefs = null;
    topRow.appendChild(this.buildPomodoro());

    const addTask = async () => {
      const text = input.value.trim();
      if (!text) return;

      const quadrant = getQuadrant(this.isUrgent, this.isImportant);

      const meta = {};
      if (this.draft.board && boards.includes(this.draft.board)) meta.board = this.draft.board;

      if (quadrant === "schedule") {
        const date = this.dateInput.value;
        if (!date) {
          this.dateInput.classList.add("input-error");
          this.dateError.textContent = "请选择日期。";
          this.dateError.classList.remove("hidden");
          this.dateInput.focus();
          return;
        }
        if (date < localDate()) {
          this.dateInput.classList.add("input-error");
          this.dateError.textContent = "日期不能早于今天。";
          this.dateError.classList.remove("hidden");
          this.dateInput.focus();
          return;
        }
        this.dateInput.classList.remove("input-error");
        this.dateError.classList.add("hidden");
        meta.date = date;
      }

      if (quadrant === "delegate") {
        const person = this.delegateInput.value.trim();
        if (!person) {
          this.delegateInput.classList.add("input-error");
          this.delegateError.textContent = "请填写负责人姓名。";
          this.delegateError.classList.remove("hidden");
          this.delegateInput.focus();
          return;
        }
        this.delegateInput.classList.remove("input-error");
        this.delegateError.classList.add("hidden");
        meta.person = person;
      }

      this.draft = { text: "", date: "", person: "", board: this.draft.board };
      input.value = "";
      this.dateInput.value = "";
      this.delegateInput.value = "";
      await this.plugin.addTask(quadrant, text, false, meta);
      await this.render();
      if (this.inputEl) this.inputEl.focus();
    };

    addBtn.addEventListener("click", addTask);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") addTask();
    });

    /* Onboarding hint while the matrix is empty */
    const total = QUADRANTS.reduce((n, q) => n + (data[q.tag] ? data[q.tag].length : 0), 0);
    if (total === 0) {
      const tagList = QUADRANTS.map((q) => this.plugin.settings.qTags[q.tag]).join(" ");
      wrap.createDiv({
        cls: "eisenhower-empty-hint",
        text: `「${this.plugin.settings.diaryFolder}」里还没有带标签的任务——在日记的待办行尾加上 ${tagList}，它就会出现在这里。`,
      });
    }

    /* ── Board filter chips: multi-select, none selected = all ── */
    const extraBoards = [];
    for (const q of QUADRANTS) {
      for (const t of data[q.tag] || []) {
        if (t.board && !boards.includes(t.board) && !extraBoards.includes(t.board)) {
          extraBoards.push(t.board);
        }
      }
    }
    const filterBoards = [...boards, ...extraBoards];
    this.boardFilters = (this.boardFilters || []).filter((b) => filterBoards.includes(b));
    if (filterBoards.length) {
      const filterRow = wrap.createDiv({ cls: "eisenhower-board-filters" });
      filterRow.createSpan({
        cls: "eisenhower-board-filter-label",
        text: "板块筛选",
        attr: { title: "可多选；不选任何板块时显示全部" },
      });
      for (const b of filterBoards) {
        const active = this.boardFilters.includes(b);
        const idx = boards.indexOf(b);
        const chip = filterRow.createEl("button", {
          cls: `eisenhower-board-filter${active ? " is-active" : ""}`,
          attr: { type: "button", "aria-pressed": active ? "true" : "false" },
        });
        chip.createSpan({
          cls: `eisenhower-board-dot ${idx >= 0 ? `board-tone-${idx % 6}` : "board-tone-other"}`,
        });
        chip.createSpan({ cls: "eisenhower-board-filter-text", text: b });
        chip.addEventListener("click", () => {
          const i = this.boardFilters.indexOf(b);
          if (i >= 0) this.boardFilters.splice(i, 1);
          else this.boardFilters.push(b);
          /* Exactly one board selected: make it the default target for new tasks */
          if (this.boardFilters.length === 1 && boards.includes(this.boardFilters[0])) {
            this.draft.board = this.boardFilters[0];
          }
          this.render();
        });
      }
      if (this.boardFilters.length) {
        const clearBtn = filterRow.createEl("button", {
          cls: "eisenhower-board-filter-clear",
          text: "清空",
          attr: { type: "button", title: "取消筛选，显示全部" },
        });
        clearBtn.addEventListener("click", () => {
          this.boardFilters = [];
          this.render();
        });
      } else {
        filterRow.createSpan({ cls: "eisenhower-board-filter-state", text: "全部" });
      }
    } else {
      this.boardFilters = [];
    }

    /* ── Matrix: axes outside, four equal cells forming a cross ── */
    const grid = wrap.createDiv({ cls: "eisenhower-matrix" });
    grid.createDiv({ cls: "matrix-axis axis-urgent", text: "紧急" });
    grid.createDiv({ cls: "matrix-axis axis-not-urgent", text: "不紧急" });
    grid.createDiv({ cls: "matrix-axis axis-important", text: "重要" });
    grid.createDiv({ cls: "matrix-axis axis-not-important", text: "不重要" });

    for (const q of QUADRANTS) {
      const quadrantEl = grid.createDiv({
        cls: `eisenhower-quadrant ${q.cls}`,
      });

      /* Quadrant data (board filter applied) */
      let tasks = data[q.tag] || [];
      if (this.boardFilters.length) {
        tasks = tasks.filter((t) => t.board && this.boardFilters.includes(t.board));
      }
      const pending = tasks.filter((t) => !t.done).length;

      /* Filter display (hide completed) — Eliminate has no "completed" state */
      const displayTasks =
        this.hideCompleted && q.tag !== "eliminate"
          ? tasks.filter((t) => !t.done)
          : tasks;

      /* Drag & Drop — cross-quadrant only; order follows due date */
      quadrantEl.addEventListener("dragover", (e) => {
        e.preventDefault();
        this.clearDropHighlights();
        quadrantEl.classList.add("quadrant-dragover");
      });
      quadrantEl.addEventListener("dragleave", (e) => {
        if (!quadrantEl.contains(e.relatedTarget)) {
          quadrantEl.classList.remove("quadrant-dragover");
        }
      });
      quadrantEl.addEventListener("drop", (e) => {
        e.preventDefault();
        this.clearDropHighlights();
        try {
          const transfer = JSON.parse(e.dataTransfer.getData("text/plain"));
          if (!transfer || !transfer.task) return;
          if (transfer.quadrant === q.tag) return;
          this.promptAndMoveTask(transfer.task, q.tag);
        } catch (err) {
          /* ignore bad data */
        }
      });

      /* Header: position in the matrix (narrow layouts), number, title, counter */
      const titleEl = quadrantEl.createDiv({ cls: "quadrant-title" });
      const mini = titleEl.createSpan({
        cls: "quadrant-mini",
        attr: { "aria-hidden": "true" },
      });
      for (const n of [1, 2, 3, 4]) {
        mini.createSpan({ cls: n === q.num ? "is-on" : "" });
      }
      titleEl.createSpan({ cls: "quadrant-number", text: String(q.num) });
      titleEl.createSpan({ cls: "quadrant-name", text: q.title });
      titleEl.createSpan({
        cls: "quadrant-counter",
        text:
          q.tag === "eliminate"
            ? `已舍弃 ${tasks.length}`
            : `${pending}/${tasks.length}`,
        attr: {
          title:
            q.tag === "eliminate"
              ? `已舍弃 ${tasks.length} 条`
              : `${pending} 条未完成 / 共 ${tasks.length} 条`,
        },
      });
      quadrantEl.createDiv({ cls: "quadrant-axes", text: q.axes });

      const taskList = quadrantEl.createDiv({ cls: "quadrant-tasks" });

      for (const task of displayTasks) {
        this.renderTask(taskList, task, q.tag);
      }

      if (displayTasks.length === 0) {
        taskList.createDiv({
          cls: "quadrant-empty",
          text:
            q.tag === "eliminate"
              ? "没有已舍弃的任务"
              : this.hideCompleted && tasks.length > 0
                ? `已隐藏 ${tasks.length} 条已完成`
                : "暂无任务",
        });
      }
    }

    if (hadFocus) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  updateExtras() {
    const quadrant = getQuadrant(this.isUrgent, this.isImportant);

    if (quadrant === "schedule") {
      this.dateInput.classList.remove("hidden");
      if (this.dateQuickBtns) this.dateQuickBtns.classList.remove("hidden");
    } else {
      this.dateInput.classList.add("hidden");
      if (this.dateQuickBtns) this.dateQuickBtns.classList.add("hidden");
    }
    // Reset date error when switching quadrants
    if (this.dateError) {
      this.dateError.classList.add("hidden");
      this.dateInput.classList.remove("input-error");
    }

    if (quadrant === "delegate") {
      this.delegateInput.classList.remove("hidden");
      if (this.delegateSuggestions) this.delegateSuggestions.classList.remove("hidden");
    } else {
      this.delegateInput.classList.add("hidden");
      if (this.delegateSuggestions) this.delegateSuggestions.classList.add("hidden");
    }
    if (this.delegateError) {
      this.delegateError.classList.add("hidden");
      this.delegateInput.classList.remove("input-error");
    }
  }

  updatePreview(el) {
    const tag = getQuadrant(this.isUrgent, this.isImportant);
    const q = QUADRANTS.find((x) => x.tag === tag);
    renderPreview(el, q);
  }

  renderTask(parent, task, quadrant) {
    const today = localDate();
    const boards = this.plugin.settings.boards || [];
    const isDropped = quadrant === "eliminate";
    const isOverdue = !isDropped && task.date && task.date < today && !task.done;
    const key = `${task.path}\u0000${task.line}`;

    const card = parent.createDiv({
      cls: `eisenhower-task ${
        isDropped ? "task-dropped" : task.done ? "task-done-row" : ""
      } ${isOverdue ? "task-overdue" : ""}`,
    });

    /* Drag & Drop — desktop only; touch uses the ⋯ menu */
    if (!Platform.isMobile) {
      card.setAttribute("draggable", "true");
      card.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData(
          "text/plain",
          JSON.stringify({ quadrant, task })
        );
        card.classList.add("task-dragging");
      });
      card.addEventListener("dragend", () => {
        card.classList.remove("task-dragging");
        this.clearDropHighlights();
      });
    }

    const topRow = card.createDiv({ cls: "task-top-row" });

    /* Dropped tasks have no checkbox: dropped is not the same as completed.
     * Drag the card back to another quadrant to make it pending again. */
    if (isDropped) {
      const mark = topRow.createSpan({
        cls: "task-dropped-mark",
        attr: { "aria-label": "已舍弃", title: "已舍弃（拖回其他象限可恢复）" },
      });
      setIcon(mark, "ban");
    } else {
      const cb = topRow.createEl("input", { attr: { type: "checkbox" } });
      cb.checked = task.done;
      cb.addEventListener("change", async () => {
        await this.plugin.toggleTask(task, cb.checked);
        await this.render();
      });
    }

    /* Task text, rendered as Obsidian markdown (links, tags) */
    const textEl = topRow.createDiv({
      cls: `task-text${task.done && !isDropped ? " done" : ""}${
        isDropped ? " dropped" : ""
      }`,
    });
    this.renderMarkdown(task.text, textEl, task.path);

    const startEditing = () => {
      if ((task.done && !isDropped) || this.editing) return;
      this.editing = true;
      const currentText = task.text;
      const editInput = document.createElement("input");
      editInput.type = "text";
      editInput.value = currentText;
      editInput.className = "task-text-editing";
      textEl.replaceWith(editInput);
      editInput.focus();
      editInput.select();
      let finished = false;
      const save = async () => {
        if (finished) return;
        finished = true;
        const newText = editInput.value.trim();
        if (newText && newText !== currentText) {
          await this.plugin.updateTaskText(task, newText);
        }
        this.finishEditing();
      };
      const cancel = () => {
        if (finished) return;
        finished = true;
        this.finishEditing();
      };
      editInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); save(); }
        if (ev.key === "Escape") { ev.preventDefault(); cancel(); }
      });
      editInput.addEventListener("blur", save);
    };

    /* Click a link or tag to follow it; click anywhere else to edit */
    textEl.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.followLink(e, task.path)) return;
      startEditing();
    });

    /* Sub-items toggle */
    if (task.children && task.children.length) {
      const open = this.expanded.has(key);
      const toggle = topRow.createSpan({
        cls: "task-children-toggle",
        text: `${open ? "▾" : "▸"} ${task.children.length}`,
        attr: { title: open ? "收起子项" : "展开子项" },
      });
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        if (open) this.expanded.delete(key);
        else this.expanded.add(key);
        this.render();
      });
    }

    if (task.board) {
      const bIdx = boards.indexOf(task.board);
      topRow.createSpan({
        cls: `task-board ${bIdx >= 0 ? `board-tone-${bIdx % 6}` : "board-other"}`,
        text: task.board,
        attr: { title: `板块：${task.board}` },
      });
    }

    if (isDropped) {
      topRow.createSpan({ cls: "task-badge badge-dropped", text: "已舍弃" });
    }

    /* Date badge / overdue — kept whichever quadrant the task sits in */
    if (task.date) {
      const badge = topRow.createSpan({
        cls: `task-badge ${isOverdue ? "badge-overdue" : "badge-date"}`,
        attr: isOverdue ? { title: "已逾期" } : {},
      });
      setIcon(badge.createSpan({ cls: "eisenhower-icon" }), isOverdue ? "alert-triangle" : "calendar");
      badge.createSpan({ text: this.formatDate(task.date) });
    }

    /* Assignee badge — any quadrant */
    if (task.person) {
      const badge = topRow.createSpan({ cls: "task-badge badge-person" });
      setIcon(badge.createSpan({ cls: "eisenhower-icon" }), "user");
      badge.createSpan({ text: task.person });
    }

    /* Source diary badge: click opens the diary note at this task's line */
    const sourceBadge = topRow.createSpan({
      cls: "task-source",
      text: task.sourceDate ? task.sourceDate.slice(5) : "日记",
      attr: { title: task.sourceDate ? `来自日记 ${task.sourceDate}` : "来自日记" },
    });
    sourceBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openSource(task);
    });

    const addMoveItems = (menu) => {
      for (const q of QUADRANTS) {
        if (q.tag === quadrant) continue;
        menu.addItem((item) => {
          item.setTitle(q.title).setIcon(q.lucide).onClick(() => {
            this.promptAndMoveTask(task, q.tag);
          });
        });
      }
    };
    const removeKeep = async () => {
      await this.plugin.removeTask(task);
      await this.render();
    };
    const removeDelete = async () => {
      await this.plugin.removeTaskFromDiary(task);
      await this.render();
    };
    /* Leaving the matrix: deleting from the diary is the default choice,
     * keeping the line is the alternative. */
    const addRemoveItems = (menu) => {
      menu.addItem((item) =>
        item
          .setTitle("移出矩阵并删除日记中的这一条")
          .setIcon("trash-2")
          .onClick(removeDelete)
      );
      menu.addItem((item) =>
        item
          .setTitle("移出矩阵（保留在日记中）")
          .setIcon("minus-circle")
          .onClick(removeKeep)
      );
    };

    /* Move menu button (desktop, on hover) */
    const moveBtn = topRow.createSpan({
      cls: "task-move",
      attr: { "aria-label": "移动到…" },
    });
    setIcon(moveBtn, "arrow-left-right");
    moveBtn.addEventListener("click", (e) => {
      const menu = new Menu();
      addMoveItems(menu);
      menu.showAtMouseEvent(e);
    });

    const removeBtn = topRow.createSpan({
      cls: "task-delete",
      attr: { "aria-label": "移出矩阵" },
    });
    setIcon(removeBtn, "x");
    removeBtn.addEventListener("click", (e) => {
      const menu = new Menu();
      addRemoveItems(menu);
      menu.showAtMouseEvent(e);
    });

    /* All actions in one menu (touch screens) */
    const more = topRow.createSpan({
      cls: "task-more",
      attr: { "aria-label": "任务操作" },
    });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = new Menu();
      if (!task.done) {
        menu.addItem((item) =>
          item.setTitle("编辑").setIcon("pencil").onClick(startEditing)
        );
      }
      menu.addItem((item) =>
        item.setTitle("在日记中打开").setIcon("file-text").onClick(() => this.openSource(task))
      );
      menu.addSeparator();
      addMoveItems(menu);
      menu.addSeparator();
      addRemoveItems(menu);
      menu.showAtMouseEvent(e);
    });

    /* Sub-items, rendered read-only */
    if (task.children && task.children.length && this.expanded.has(key)) {
      const childrenEl = card.createDiv({ cls: "task-children" });
      this.renderMarkdown(dedent(task.children), childrenEl, task.path).then(() => {
        childrenEl
          .querySelectorAll("input[type=checkbox]")
          .forEach((el) => el.setAttribute("disabled", ""));
      });
    }
  }

  async openSource(task) {
    const file = this.app.vault.getAbstractFileByPath(task.path);
    if (!file) {
      new Notice("找不到对应的日记。");
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file, { eState: { line: task.line } });
  }

  renderMarkdown(markdown, el, sourcePath) {
    const path = sourcePath || "";
    const render = MarkdownRenderer.render
      ? MarkdownRenderer.render(this.app, markdown, el, path, this.mdComponent)
      : MarkdownRenderer.renderMarkdown(markdown, el, path, this.mdComponent);
    return Promise.resolve(render).then(() => {
      el.querySelectorAll("a.internal-link").forEach((a) => {
        a.addEventListener("mouseover", (event) => {
          this.app.workspace.trigger("hover-link", {
            event,
            source: VIEW_TYPE,
            hoverParent: this,
            targetEl: a,
            linktext: a.getAttribute("data-href") || a.getAttribute("href"),
            sourcePath: path,
          });
        });
      });
    });
  }

  /* Returns true if the click landed on a link or tag and was handled */
  followLink(e, sourcePath) {
    const a = e.target.closest("a");
    if (!a) return false;
    if (a.hasClass("internal-link")) {
      e.preventDefault();
      const target = a.getAttribute("data-href") || a.getAttribute("href");
      this.app.workspace.openLinkText(target, sourcePath || "", Keymap.isModEvent(e));
      return true;
    }
    if (a.hasClass("tag")) {
      e.preventDefault();
      const search = this.app.internalPlugins?.getPluginById?.("global-search");
      if (search && search.instance) {
        search.instance.openGlobalSearch(`tag:${a.getAttribute("href")}`);
      }
      return true;
    }
    return true; /* external links: let the browser open them */
  }

  formatDate(dateStr) {
    const [y, m, d] = dateStr.split("-");
    return `${parseInt(m)}月${parseInt(d)}日`;
  }
}

/* ── Settings Tab ── */

class EisenhowerSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async save() {
    await this.plugin.saveSettings();
    this.plugin.refreshViews();
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "日记四象限 — 设置" });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "任务就住在你的日记里：待办行带上象限标签就会进入对应象限，例如  - [ ] 写周报 #q1 👤 小王 📅 2026-12-30",
    });

    new Setting(containerEl)
      .setName("日记目录")
      .setDesc("只扫描这个目录下的 Markdown 笔记。")
      .addText((text) =>
        text
          .setPlaceholder("10-个人日记")
          .setValue(this.plugin.settings.diaryFolder)
          .onChange(async (value) => {
            this.plugin.settings.diaryFolder = value.trim() || DEFAULT_SETTINGS.diaryFolder;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("排除目录")
      .setDesc("每行一个目录路径，扫描时跳过（模板目录等）。")
      .addTextArea((text) =>
        text
          .setPlaceholder("10-个人日记/模板")
          .setValue((this.plugin.settings.excludeFolders || []).join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.excludeFolders = value
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            await this.save();
          })
      );

    containerEl.createEl("h3", { text: "板块" });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "日记里「新任务标题」下的小节标题（如 ### 自媒体主线）就是板块；这里调整名称与顺序。改名不会改写已有日记的小节，旧小节按原名称保留。新任务默认进第一个板块。",
    });
    const boards = this.plugin.settings.boards || [];
    boards.forEach((name, idx) => {
      const setting = new Setting(containerEl)
        .setName(`板块 ${idx + 1}`)
        .addText((text) =>
          text.setValue(name).onChange(async (value) => {
            const v = value.trim();
            if (!v) return;
            boards[idx] = v;
            await this.save();
          })
        );
      setting.addExtraButton((btn) =>
        btn
          .setIcon("chevron-up")
          .setTooltip("上移")
          .onClick(async () => {
            if (idx === 0) return;
            [boards[idx - 1], boards[idx]] = [boards[idx], boards[idx - 1]];
            await this.save();
            this.display();
          })
      );
      setting.addExtraButton((btn) =>
        btn
          .setIcon("chevron-down")
          .setTooltip("下移")
          .onClick(async () => {
            if (idx === boards.length - 1) return;
            [boards[idx + 1], boards[idx]] = [boards[idx], boards[idx + 1]];
            await this.save();
            this.display();
          })
      );
      setting.addExtraButton((btn) =>
        btn
          .setIcon("trash-2")
          .setTooltip("删除板块")
          .onClick(async () => {
            boards.splice(idx, 1);
            await this.save();
            this.display();
          })
      );
    });
    new Setting(containerEl)
      .setName("添加板块")
      .setDesc("新增一个板块名称，再到上面改名。")
      .addButton((btn) =>
        btn.setButtonText("添加").onClick(async () => {
          boards.push(`新板块${boards.length + 1}`);
          await this.save();
          this.display();
        })
      );

    containerEl.createEl("h3", { text: "象限标签" });
    for (const q of QUADRANTS) {
      new Setting(containerEl)
        .setName(`${q.num}. ${q.title} 标签`)
        .setDesc(q.subtitle)
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_SETTINGS.qTags[q.tag])
            .setValue(this.plugin.settings.qTags[q.tag])
            .onChange(async (value) => {
              let tag = value.trim() || DEFAULT_SETTINGS.qTags[q.tag];
              if (!tag.startsWith("#")) tag = `#${tag}`;
              this.plugin.settings.qTags[q.tag] = tag;
              await this.save();
            })
        );
    }

    new Setting(containerEl)
      .setName("已完成任务保留天数")
      .setDesc("已完成且带标签的任务，只在来源日记距今不超过这些天时显示；填 -1 则完全不显示已完成任务。")
      .addText((text) =>
        text
          .setPlaceholder("7")
          .setValue(String(this.plugin.settings.doneWithinDays))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.doneWithinDays = Number.isFinite(n)
              ? n
              : DEFAULT_SETTINGS.doneWithinDays;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("新任务标题")
      .setDesc("当天日记里有这个标题时，新任务追加到它名下；没有就追加到文末。")
      .addText((text) =>
        text
          .setPlaceholder("今天要完成的事")
          .setValue(this.plugin.settings.newTaskHeading)
          .onChange(async (value) => {
            this.plugin.settings.newTaskHeading = value.trim();
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("日记文件路径")
      .setDesc("新任务写到哪里。占位符：{{YYYY}}、{{MM}}、{{DD}}、{{YYYY-MM-DD}}；文件不存在时自动新建。")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.dailyNotePath)
          .setValue(this.plugin.settings.dailyNotePath)
          .onChange(async (value) => {
            this.plugin.settings.dailyNotePath = value.trim() || DEFAULT_SETTINGS.dailyNotePath;
            await this.save();
          })
      );

    new Setting(containerEl)
      .setName("日记模板")
      .setDesc("新建当天日记时套用的模板（可选）。支持 {{date}} 与 {{title}}。")
      .addText((text) =>
        text
          .setPlaceholder("10-个人日记/模板/日记.md")
          .setValue(this.plugin.settings.dailyTemplate)
          .onChange(async (value) => {
            this.plugin.settings.dailyTemplate = value.trim();
            await this.save();
          })
      );

    containerEl.createEl("h3", { text: "番茄钟" });
    const pomodoroFields = [
      ["pomodoroFocusMinutes", "focus", "专注时长（分钟）", "默认 25 分钟。"],
      ["pomodoroShortMinutes", "short", "短休时长（分钟）", "默认 5 分钟。"],
      ["pomodoroLongMinutes", "long", "长休时长（分钟）", "默认 15 分钟。"],
    ];
    for (const [key, mode, name, desc] of pomodoroFields) {
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addText((text) =>
          text
            .setPlaceholder(String(DEFAULT_SETTINGS[key]))
            .setValue(String(this.plugin.settings[key]))
            .onChange(async (value) => {
              const n = Number(value);
              this.plugin.settings[key] =
                Number.isFinite(n) && n > 0
                  ? Math.min(180, Math.max(1, Math.round(n)))
                  : DEFAULT_SETTINGS[key];
              const p = this.plugin.pomodoro;
              if (p && !p.running && p.mode === mode) {
                p.remaining = pomodoroDurationSeconds(this.plugin.settings, mode);
              }
              await this.save();
            })
        );
    }
  }
}

/* ── Main Plugin ── */

class EisenhowerMatrixPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.initPomodoro();

    this.registerView(VIEW_TYPE, (leaf) => new EisenhowerView(leaf, this));

    this.addRibbonIcon("layout-grid", "四象限", () => {
      this.activateView();
    });

    this.addCommand({
      id: "open-eisenhower-matrix",
      name: "打开四象限矩阵",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "add-task",
      name: "添加任务到今天的日记",
      callback: () => new QuickAddModal(this.app, this).open(),
    });

    this.addSettingTab(new EisenhowerSettingTab(this.app, this));

    this.registerHoverLinkSource(VIEW_TYPE, {
      display: "四象限",
      defaultMod: true,
    });

    /* Live reload: diary notes are the source of truth */
    this.registerEvent(this.app.vault.on("modify", (f) => this.onVaultChange(f.path)));
    this.registerEvent(this.app.vault.on("create", (f) => this.onVaultChange(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.onVaultChange(f.path)));
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => this.onVaultChange(f.path, oldPath))
    );
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];

    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }

    workspace.revealLeaf(leaf);
  }

  onunload() {}

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      qTags: { ...DEFAULT_SETTINGS.qTags, ...(saved.qTags || {}) },
      excludeFolders: Array.isArray(saved.excludeFolders)
        ? saved.excludeFolders
        : [...DEFAULT_SETTINGS.excludeFolders],
      boards: Array.isArray(saved.boards)
        ? saved.boards.map((b) => String(b).trim()).filter(Boolean)
        : [...DEFAULT_SETTINGS.boards],
    };
    /* v0.2 and earlier had an optional auto-complete on Eliminate */
    delete this.settings.autoCompleteEliminate;
  }

  /* Pomodoro state: persisted with settings, never touches any task */
  initPomodoro() {
    this.pomodoro = normalizePomodoroState(this.settings.pomodoroState, this.settings);
    /* The countdown expired while Obsidian was closed: don't count it, just idle */
    if (this.pomodoro.running && this.pomodoro.endAt <= Date.now()) {
      this.pomodoro.running = false;
      this.pomodoro.endAt = 0;
      this.pomodoro.remaining = pomodoroDurationSeconds(this.settings, this.pomodoro.mode);
    }
    this.settings.pomodoroState = { ...this.pomodoro };
  }

  async saveSettings() {
    if (this.pomodoro) this.settings.pomodoroState = { ...this.pomodoro };
    await this.saveData(this.settings);
  }

  /* ── Scanning ── */

  isDiaryPath(path) {
    if (!path || !path.endsWith(".md")) return false;
    const folder = normalizePath(String(this.settings.diaryFolder || "")).replace(/\/+$/, "");
    if (folder && !(path === folder || path.startsWith(`${folder}/`))) return false;
    const excluded = this.settings.excludeFolders || [];
    for (const ex of excluded) {
      const p = normalizePath(String(ex)).replace(/\/+$/, "");
      if (p && (path === p || path.startsWith(`${p}/`))) return false;
    }
    return true;
  }

  diaryFiles() {
    return this.app.vault.getMarkdownFiles().filter((f) => this.isDiaryPath(f.path));
  }

  async loadMatrix() {
    const files = this.diaryFiles();
    const contents = await Promise.all(
      files.map(async (f) => {
        try {
          return await this.app.vault.cachedRead(f);
        } catch (err) {
          return null;
        }
      })
    );
    const tasks = [];
    for (let i = 0; i < files.length; i++) {
      if (contents[i] == null) continue;
      tasks.push(
        ...extractTasks(contents[i], {
          path: files[i].path,
          qTags: this.settings.qTags,
          heading: this.settings.newTaskHeading,
        })
      );
    }
    return buildMatrix(tasks, {
      today: localDate(),
      doneWithinDays: Number(this.settings.doneWithinDays),
    });
  }

  /* ── Writing (single line, atomic per file) ── */

  async editFile(target, edit) {
    const file = this.app.vault.getAbstractFileByPath(target.path);
    if (!(file instanceof TFile)) {
      new Notice("找不到日记文件，已刷新。");
      this.refreshViews();
      return null;
    }
    let conflict = false;
    let result = null;
    await this.app.vault.process(file, (content) => {
      try {
        const r = edit(content);
        result = r;
        return r.content;
      } catch (err) {
        if (err instanceof ConflictError) {
          conflict = true;
          return content;
        }
        throw err;
      }
    });
    if (conflict) {
      new Notice("日记里的任务已变化，已刷新。");
      this.refreshViews();
      return null;
    }
    return result;
  }

  async mutateLine(target, transform) {
    return this.editFile(target, (content) =>
      replaceTaskLine(content, target, transform)
    );
  }

  toggleTask(task, done) {
    return this.mutateLine(task, (raw) => lineSetDone(raw, done));
  }

  updateTaskText(task, newText) {
    return this.mutateLine(task, (raw) => lineSetText(raw, newText, this.settings.qTags));
  }

  /* Leave the matrix but keep the line in the diary: strip the quadrant tag */
  removeTask(task) {
    return this.mutateLine(task, (raw) => lineClearQuadrant(raw, this.settings.qTags));
  }

  /* Leave the matrix and delete the task from the diary (line + sub-items) */
  removeTaskFromDiary(task) {
    return this.editFile(task, (content) => deleteTaskLine(content, task));
  }

  moveTask(task, toQuadrant, meta = {}) {
    const qTags = this.settings.qTags;
    return this.mutateLine(task, (raw) =>
      moveTaskLine(raw, toQuadrant, {
        qTags,
        date: meta && meta.date,
        person: meta && meta.person,
      })
    );
  }

  /* New tasks land in today's diary (created from template when missing) */
  async addTask(quadrant, text, done, meta = {}) {
    const today = localDate();
    const qTags = this.settings.qTags;
    const line = formatTaskLine(
      {
        text,
        done: !!done,
        q: quadrant,
        date: meta.date || null,
        person: meta.person || null,
      },
      qTags
    );
    const path = normalizePath(expandDate(this.settings.dailyNotePath, today));
    const file = this.app.vault.getAbstractFileByPath(path);

    if (!(file instanceof TFile)) {
      const dir = path.split("/").slice(0, -1).join("/");
      await this.ensureFolder(dir);
      let content = "";
      if (this.settings.dailyTemplate) {
        const tpl = this.app.vault.getAbstractFileByPath(
          normalizePath(this.settings.dailyTemplate)
        );
        if (tpl instanceof TFile) {
          try {
            const tplText = await this.app.vault.read(tpl);
            content = renderTemplate(tplText, {
              date: today,
              title: path.split("/").pop().replace(/\.md$/, ""),
            });
          } catch (err) {
            content = "";
          }
        }
      }
      if (!content) {
        content = buildDiarySkeleton(this.settings.newTaskHeading, this.settings.boards || []);
      }
      content = insertTaskIntoSection(
        content,
        this.settings.newTaskHeading,
        line,
        meta.board || null,
        { boards: this.settings.boards || [] }
      );
      await this.app.vault.create(path, content);
      return path;
    }

    await this.app.vault.process(file, (content) =>
      insertTaskIntoSection(content, this.settings.newTaskHeading, line, meta.board || null, {
        boards: this.settings.boards || [],
      })
    );
    return path;
  }

  async ensureFolder(dir) {
    if (!dir) return;
    const parts = dir.split("/");
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch (err) {
          /* already exists */
        }
      }
    }
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof EisenhowerView) leaf.view.requestRefresh();
    }
  }

  onVaultChange(path, oldPath) {
    if (this.isDiaryPath(path) || (oldPath && this.isDiaryPath(oldPath))) {
      this.refreshViews();
    }
  }
}

/* Exposed for tests */
EisenhowerMatrixPlugin.model = {
  DEFAULT_SETTINGS,
  QUADRANTS,
  TASK_LINE,
  ConflictError,
  localDate,
  diffDays,
  dedent,
  escapeRegExp,
  normalizeSpaces,
  stripQuadrantTag,
  parseTaskBody,
  parseTaskLine,
  formatTaskLine,
  lineSetDone,
  lineSetQuadrant,
  lineClearQuadrant,
  deleteTaskLine,
  moveTaskLine,
  lineSetText,
  lineSetDate,
  lineSetPerson,
  dayFromPath,
  cleanBoardName,
  extractTasks,
  buildMatrix,
  replaceTaskLine,
  insertTaskIntoSection,
  buildDiarySkeleton,
  expandDate,
  renderTemplate,
  getQuadrant,
  POMODORO_MODES,
  POMODORO_MODE_ORDER,
  pomodoroMinutes,
  pomodoroDurationSeconds,
  formatPomodoroClock,
  normalizePomodoroState,
};

module.exports = EisenhowerMatrixPlugin;
