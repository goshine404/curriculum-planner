const STORAGE_KEY = "curriculum_planner_session_v9";

let state = createEmptyState(8);
let historyStack = [];
const MAX_HISTORY_STEPS = 20;

let draggedCardId = null;
let searchQuery = "";
let selectedBlockFilter = "ALL";
let heightMode = "zet"; // "zet" | "auto"

function pushHistory() {
  try {
    historyStack.push(structuredClone(state));
    if (historyStack.length > MAX_HISTORY_STEPS) historyStack.shift();
  } catch (err) {
    console.warn("Ошибка истории Undo:", err);
  }
}

function undoAction() {
  if (historyStack.length === 0) { alert("Нет действий для отмены."); return; }
  state = historyStack.pop();
  renderApp();
}

function createEmptyState(semesterCount = 8, planTitle = "Новый учебный план") {
  return {
    planTitle,
    semesterCount: Math.max(1, Math.min(14, Number(semesterCount) || 8)),
    zetScale: 28,
    disciplines: []
  };
}

// ============================================================================
// 1. ПАРСЕР PLX (5 ВИДОВ КОНТРОЛЯ И 7 ВИДОВ ЧАСОВ)
// ============================================================================

function parsePlxXml(xmlText) {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlText, "text/xml");
  const parseError = xmlDoc.querySelector("parsererror");
  if (parseError) throw new Error("Ошибка разбора XML: " + parseError.textContent);

  const getRows = (tagName) => Array.from(xmlDoc.getElementsByTagName(tagName)).map((el) => {
    const attrs = {};
    for (const attr of el.attributes) attrs[attr.name] = attr.value;
    return attrs;
  });

  const oopRows = getRows("ООП");
  const mainOop = oopRows.find((r) => !r.КодРодительскогоООП) || oopRows[0] || {};
  const profileOop = oopRows.find((r) => r.КодРодительскогоООП) || {};
  const planMeta = getRows("Планы")[0] || {};

  let planTitle = `${(mainOop.Шифр || "").trim()} ${(mainOop.Название || "").trim()}`.trim();
  if ((profileOop.Название || "").trim()) planTitle += ` (${profileOop.Название.trim()})`;

  const years = parseInt(planMeta.СрокОбучения || "4", 10);
  const semsPerCourse = parseInt(planMeta.СеместровНаКурсе || "2", 10);
  const semesterCount = Math.max(1, years * semsPerCourse);

  const departments = {};
  getRows("Кафедры").forEach((r) => { if (r.Код) departments[r.Код] = r.Название || ""; });

  const cycles = {};
  getRows("ПланыЦиклы").forEach((r) => {
    if (r.Код) {
      cycles[r.Код] = {
        id: (r.Идентификатор || "").trim(),
        name: (r.Цикл || "").trim(),
        is_optional: (r.Факультативы || "").toLowerCase() === "true"
      };
    }
  });


  const compNodes = {};
  getRows("ПланыКомпетенции").forEach((r) => {
    if (r.Код && (r.Удалена || "false").toLowerCase() !== "true") {
      compNodes[r.Код] = { code: r.ШифрКомпетенции || "", parent_id: r.КодРодителя };
    }
  });

  const rowIndicators = {}, rowTopComps = {};
  getRows("ПланыКомпетенцииДисциплины").forEach((link) => {
    const rowId = link.КодСтроки, node = compNodes[link.КодКомпетенции];
    if (!rowId || !node) return;
    if (!rowIndicators[rowId]) rowIndicators[rowId] = [];
    if (!rowTopComps[rowId]) rowTopComps[rowId] = [];
    const indCode = node.code;
    const parent = compNodes[node.parent_id];
    const topCode = parent ? parent.code : indCode;
    if (indCode && !rowIndicators[rowId].includes(indCode)) rowIndicators[rowId].push(indCode);
    if (topCode && !rowTopComps[rowId].includes(topCode)) rowTopComps[rowId].push(topCode);
  });

    const workload = {};
  getRows("ПланыНовыеЧасы").forEach((r) => {
    if (r.КодТипаЧасов && r.КодТипаЧасов !== "1") return;
    const objId = r.КодОбъекта, wCode = r.КодВидаРаботы;
    if (!objId || !wCode) return;

    const course = parseInt(r.Курс || "0", 10);
    const sem = parseInt(r.Семестр || "0", 10);
    const absSem = course > 0 && sem > 0 ? (course - 1) * semsPerCourse + sem : sem;
    if (absSem <= 0) return;

    if (!workload[objId]) workload[objId] = {};
    if (!workload[objId][absSem]) {
      workload[objId][absSem] = {
        zet: 0, lek: 0, lab: 0, pr: 0, ksr: 0, krp: 0, sr: 0, ctrl_h: 0,
        weeks: 0, days: 0, controls: []
      };
    }
    const cell = workload[objId][absSem];

    if (wCode === "51") {
      cell.weeks = parseInt(r.Недель || "0", 10);
      cell.days = parseInt(r.Дней || "0", 10);
      return;
    }

    // 5 видов контроля (просто метки)
    if (wCode === "1") { if (!cell.controls.includes("exam")) cell.controls.push("exam"); return; }
    if (wCode === "2") { if (!cell.controls.includes("credit")) cell.controls.push("credit"); return; }
    if (wCode === "3") { if (!cell.controls.includes("diff_credit")) cell.controls.push("diff_credit"); return; }
    if (wCode === "4") { if (!cell.controls.includes("kp")) cell.controls.push("kp"); return; }
    if (wCode === "5") { if (!cell.controls.includes("kr")) cell.controls.push("kr"); return; }

    // 7 видов часов + ЗЕТ
    const amount = parseFloat((r.Количество || "0").replace(",", ".")) || 0;
    if (amount === 0) return;

    if (wCode === "50") cell.zet = amount;
    else if (wCode === "101") cell.lek += amount;
    else if (wCode === "102") cell.lab += amount;
    else if (wCode === "103" || wCode === "104") cell.pr += amount;
    else if (wCode === "106") cell.ksr += amount;
    else if (wCode === "114") cell.krp += amount;
    else if (wCode === "107") cell.sr += amount;
    else if (wCode === "108") cell.ctrl_h += amount;
  });

  const rowsSorted = getRows("ПланыСтроки").sort((a, b) => parseInt(a.Порядок || 9999, 10) - parseInt(b.Порядок || 9999, 10));

  // Запоминаем родительские строки (модули и блоки ДВ)
  const parentRowsById = {};
  rowsSorted.forEach((r) => { if (r.Код) parentRowsById[r.Код] = r; });

  const alternativesByParent = {};
  rowsSorted.forEach((r) => {
    const parentId = r.КодРодителя;
    if (!parentId) return;
    const parent = parentRowsById[parentId] || {};
    const parentCode = (parent.ДисциплинаКод || "").toUpperCase();
    const parentTitle = (parent.Дисциплина || "").toLowerCase();

    // Собираем альтернативы ТОЛЬКО для реальных дисциплин по выбору (ДВ), но НЕ для обязательных модулей (БЖД + ОВП)
    const isElectiveParent = parentCode.includes("ДВ") || parentTitle.includes("по выбору");
    if (!isElectiveParent) return;

    if (!alternativesByParent[parentId]) alternativesByParent[parentId] = [];
    alternativesByParent[parentId].push(`${(r.ДисциплинаКод || "").trim()} ${(r.Дисциплина || "").trim()}`.trim());
  });


  const cards = [], semOrderCounter = {};
  let cardSeq = 1;

  rowsSorted.forEach((r) => {
    const rowId = r.Код, typeObj = r.ТипОбъекта;
    if (!rowId || typeObj === "5" || typeObj === "1" || (r.СчитатьВПлане || "true").toLowerCase() !== "true") return;

    const cycle = cycles[r.КодБлока] || {};
    const semDict = workload[rowId];
    if (!semDict) return;

    const code = (r.ДисциплинаКод || "").trim();
    const title = (r.Дисциплина || "").trim();
    const dept = departments[r.КодКафедры] || "";
    const parentId = r.КодРодителя;
    const parentAlternatives = parentId && alternativesByParent[parentId] ? alternativesByParent[parentId] : [];
    const activeSems = Object.keys(semDict).map(Number).sort((a, b) => a - b);

    activeSems.forEach((absSem) => {
      const sData = semDict[absSem];
      const orderMap = { exam: 1, credit: 2, diff_credit: 3, kp: 4, kr: 5 };
      const sortedControls = [...sData.controls].sort((a, b) => (orderMap[a] || 9) - (orderMap[b] || 9));
      const duration = sData.weeks || sData.days ? (sData.days ? `${sData.weeks} нед. ${sData.days} дн.` : `${sData.weeks} нед.`) : "";

      let alternativesStr = "", altCount = 0;
      if (parentAlternatives.length > 1) {
        const otherAlts = parentAlternatives.filter(item => !item.includes(code));
        altCount = otherAlts.length;
        alternativesStr = otherAlts.join("; ");
      }

      if (!semOrderCounter[absSem]) semOrderCounter[absSem] = 0;

      const isPeElective = title.toLowerCase().includes("физической культуре и спорту") && (sData.zet === 0);
      const isFtd = Boolean(cycle.is_optional) || code.toUpperCase().startsWith("ФТД") || (cycle.id || "").toUpperCase().startsWith("ФТД");

      cards.push({
        id: `d${cardSeq++}`, code, title, semester: absSem, order: semOrderCounter[absSem]++,
        zet: sData.zet,
        isPeElective,
        isFtd,
        controls: sortedControls,
        hoursLek: sData.lek, hoursLab: sData.lab, hoursPr: sData.pr,
        hoursKsr: sData.ksr, hoursKrp: sData.krp, hoursSr: sData.sr, hoursControl: sData.ctrl_h,
        duration, color: isFtd ? "#f1f5f9" : (isPeElective ? "#ecfeff" : getStandardBlockColor(code)),
        department: dept,
        competencies: (rowTopComps[rowId] || []).sort().join(", "),
        indicators: (rowIndicators[rowId] || []).sort().join(", "),
        alternatives: alternativesStr, alternativesCount: altCount,
        cleanNotes: cycle.name ? `${cycle.id || ""} — ${cycle.name}`.replace(/^ — | — $/g, "") : ""
      });
    });
  });

  return {
    planTitle, semesterCount, zetScale: 28,
    // Оставляем курсы с ЗЕТ > 0, а также элективную физкультуру с 0 ЗЕТ
    disciplines: cards.filter((d) => d.zet > 0 || d.isPeElective).map(normalizePlxDiscipline),
    links: []
  };
}

function normalizePlxDiscipline(raw) {
  const d = { ...raw };
  d.controls = Array.isArray(d.controls) ? d.controls.filter(Boolean) : (d.control ? [d.control] : []);
  d.hoursLek = Number(d.hoursLek || 0);
  d.hoursLab = Number(d.hoursLab || 0);
  d.hoursPr = Number(d.hoursPr || 0);
  d.hoursKsr = Number(d.hoursKsr ?? d.ksrHours ?? 0);
  d.hoursKrp = Number(d.hoursKrp || 0);
  d.hoursSr = Number(d.hoursSr || 0);
  d.hoursControl = Number(d.hoursControl ?? d.controlHours ?? 0);

  d.isPeElective = Boolean(d.isPeElective) || (String(d.title || "").toLowerCase().includes("физической культуре и спорту") && Number(d.zet) === 0);
  const codeUpper = String(d.code || "").trim().toUpperCase();
  if (codeUpper.startsWith("ФТД")) {
    d.isFtd = true;
  } else if (codeUpper.startsWith("Б1") || codeUpper.startsWith("Б2") || codeUpper.startsWith("Б3")) {
    d.isFtd = false;
  } else {
    d.isFtd = Boolean(d.isFtd);
  }


  d.indicators = d.indicators || "";
  d.alternatives = d.alternatives || "";
  const isMandatoryModule = String(d.code || "").toUpperCase().startsWith("Б1.О") &&
    (String(d.title || "").toLowerCase().includes("безопасность жизнедеятельности") ||
     String(d.title || "").toLowerCase().includes("военной подготовки"));
  if (isMandatoryModule) d.alternatives = "";

  d.alternativesCount = computeAlternativesCount(d.alternatives, d.alternativesCount);
  d.duration = d.duration || "";
  d.cleanNotes = d.cleanNotes || "";
  return d;
}




function computeAlternativesCount(alternativesText, explicitCount = null) {
  if (typeof explicitCount === "number" && !Number.isNaN(explicitCount) && explicitCount > 0) return explicitCount;
  const clean = String(alternativesText || "").trim();
  if (!clean) return 0;
  return clean.split(";").map((s) => s.trim()).filter(Boolean).length;
}

function calculateHoursBalance(disc) {
  const lek = Number(disc.hoursLek || 0), lab = Number(disc.hoursLab || 0), pr = Number(disc.hoursPr || 0);
  const ksr = Number(disc.hoursKsr || 0), krp = Number(disc.hoursKrp || 0), sr = Number(disc.hoursSr || 0), ctrl = Number(disc.hoursControl || 0);
  const totalHours = lek + lab + pr + ksr + krp + sr + ctrl;
  const expectedHours = Number(disc.zet || 0) * 36;

  // Для элективной физкультуры (0 ЗЕТ) объём считается по сумме часов ("Итого"), проверка ЗЕТ*36 не применяется
  const isBalanced = disc.isPeElective ? true : Math.abs(totalHours - expectedHours) < 0.01;
  return { lek, lab, pr, ksr, krp, sr, ctrl, totalHours, expectedHours, isBalanced };
}

// ============================================================================
// 2. ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ И ОТРИСОВКА ДОСКИ
// ============================================================================

function getBlockCode(code = "") {
  const c = code.trim().toUpperCase();
  if (c.startsWith("Б1.В.ДВ") || c.includes(".ДВ.")) return "Б1.В.ДВ";
  if (c.startsWith("Б1.О")) return "Б1.О";
  if (c.startsWith("Б1.В")) return "Б1.В";
  if (c.startsWith("Б2")) return "Б2";
  if (c.startsWith("Б3")) return "Б3";
  return "Прочее";
}

function getStandardBlockColor(code = "") {
  switch (getBlockCode(code)) {
    case "Б1.О": return "#dbeafe";
    case "Б1.В": return "#dcfce7";
    case "Б1.В.ДВ": return "#fef3c7";
    case "Б2": return "#f3e8ff";
    case "Б3": return "#ffe4e6";
    default: return "#e2e8f0";
  }
}

function getContrastTextColor(hexColor) {
  const hex = (hexColor || "#dbeafe").replace("#", "");
  const r = parseInt(hex.substring(0, 2), 16) || 219;
  const g = parseInt(hex.substring(2, 4), 16) || 234;
  const b = parseInt(hex.substring(4, 6), 16) || 254;
  return (r * 299 + g * 587 + b * 114) / 1000 > 145 ? "#0f172a" : "#ffffff";
}

function getShortControlLabel(c) {
  return { exam: "ЭКЗ", credit: "ЗАЧ", diff_credit: "ЗчО", kp: "КП", kr: "КР" }[c] || c;
}

function getFullControlLabel(c) {
  return { exam: "Экзамен", credit: "Зачёт", diff_credit: "Зачёт с оц.", kp: "КП", kr: "КР" }[c] || c;
}

function generateId(prefix = "id") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function saveToSessionStorage() {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
}

function prepareStateObject(rawState) {
  const validDisciplines = (rawState.disciplines || [])
    .map(normalizePlxDiscipline)
    .filter((d) => Number(d.zet) > 0 || d.isPeElective);

  return {
    planTitle: rawState.planTitle || "Новый учебный план",
    semesterCount: Number(rawState.semesterCount) || 8,
    zetScale: Number(rawState.zetScale) || 28,
    disciplines: validDisciplines
  };
}

function renderApp() {
  state.disciplines = state.disciplines.filter((d) => Number(d.zet) > 0 || d.isPeElective);
  saveToSessionStorage();

  document.getElementById("plan-title").value = state.planTitle;
  document.getElementById("sem-count-display").textContent = state.semesterCount;
  document.getElementById("zet-scale").value = state.zetScale;
  document.getElementById("empty-plan-banner").classList.toggle("hidden", state.disciplines.length > 0);

  const multiGroupsMap = buildMultiCourseGroups();
  renderGlobalSummary();

  const container = document.getElementById("semesters-container");
  container.innerHTML = "";

  for (let sem = 1; sem <= state.semesterCount; sem++) {
    const semDisciplines = state.disciplines.filter((d) => d.semester === sem).sort((a, b) => a.order - b.order);
    const totalZet = semDisciplines
      .filter((d) => !d.isFtd)
      .reduce((sum, d) => sum + Number(d.zet || 0), 0);

    const counts = { exam: 0, credit: 0, diff_credit: 0, kp: 0, kr: 0 };
    semDisciplines.forEach((d) => (d.controls || []).forEach((c) => { if (counts[c] !== undefined) counts[c]++; }));

    let zetStatusClass = "ok";
    if (totalZet > 33) zetStatusClass = "over";
    else if (totalZet < 27 && totalZet > 0) zetStatusClass = "warn";

    const colEl = document.createElement("div");
    colEl.className = "semester-column";
    colEl.innerHTML = `
      <div class="semester-header">
        <div class="semester-header-top"><span>Семестр ${sem}</span><span class="zet-badge ${zetStatusClass}">${totalZet} ЗЕТ</span></div>
        <div class="semester-stats">
          <span>Экз: <b>${counts.exam}</b></span><span>Зач: <b>${counts.credit}</b></span>
          <span>ЗчО: <b>${counts.diff_credit}</b></span><span>КП: <b>${counts.kp}</b></span><span>КР: <b>${counts.kr}</b></span>
        </div>
      </div>`;

    const bodyEl = document.createElement("div");
    bodyEl.className = "semester-body";
    bodyEl.dataset.semester = sem;
    setupColumnDropZone(bodyEl, sem);

    semDisciplines.forEach((disc) => bodyEl.appendChild(createDisciplineCardElement(disc, multiGroupsMap)));
    colEl.appendChild(bodyEl);
    container.appendChild(colEl);
  }
  requestAnimationFrame(drawAllArrows);
}

function normalizeCourseTitle(title = "") {
  return String(title)
    .replace(/\(\s*(?:ч\.|часть)\s*\d+\s*\)/gi, "")
    .trim()
    .toLowerCase();
}

function buildMultiCourseGroups() {
  const groups = {};
  const seenIds = new Set();

  state.disciplines.forEach((d) => {
    if (!d.id || seenIds.has(d.id)) return;
    seenIds.add(d.id);

    let key = "";
    if (d.code && d.code.trim()) {
      key = `code:${d.code.trim().toUpperCase()}`;
    } else {
      const cleanTitle = normalizeCourseTitle(d.title);
      if (cleanTitle) key = `title:${cleanTitle}`;
    }
    if (!key) return;

    if (!groups[key]) groups[key] = [];
    groups[key].push(d);
  });

  Object.keys(groups).forEach((k) => {
    // Считаем курс многосеместровым только если есть >= 2 уникальных карточек
    if (groups[k].length < 2) {
      delete groups[k];
    } else {
      groups[k].sort((a, b) => a.semester - b.semester || a.order - b.order);
    }
  });
  return groups;
}


function createDisciplineCardElement(disc, multiGroupsMap) {
  const card = document.createElement("div");
  card.className = "discipline-card";
  card.dataset.id = disc.id;
  card.draggable = true;

  const rawZet = Number(disc.zet || 0);
  if (heightMode === "auto") {
    card.style.height = "auto";
    card.classList.add("auto-height-card");
  } else {
    const visualZet = disc.isPeElective ? 1.5 : Math.max(1, rawZet);
    card.style.height = `${visualZet * state.zetScale}px`;
  }
  if (disc.isPeElective) card.classList.add("pe-elective-card");
  if (disc.isFtd) card.classList.add("ftd-card");

  const bgColor = disc.color || "#dbeafe";
  card.style.backgroundColor = bgColor;
  card.style.color = getContrastTextColor(bgColor);

  const blockCode = getBlockCode(disc.code);
  let isFilteredOut = false;
  if (selectedBlockFilter !== "ALL") {
    if (!(selectedBlockFilter === "Б1.В" && (blockCode === "Б1.В" || blockCode === "Б1.В.ДВ")) && blockCode !== selectedBlockFilter) isFilteredOut = true;
  }
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    const matchText = `${disc.title} ${disc.code} ${disc.competencies} ${disc.department} ${disc.alternatives}`.toLowerCase();
    if (!matchText.includes(q)) isFilteredOut = true;
  }
  if (isFilteredOut) card.classList.add("dimmed");

  const controlsHtml = (disc.controls || []).map((c) => `<span class="control-badge control-${c}">${getShortControlLabel(c)}</span>`).join("");
  const altCount = computeAlternativesCount(disc.alternatives, disc.alternativesCount);
  let altHtml = "";
  if (altCount > 5) altHtml = `<div class="card-iot-banner">ИОТ ${disc.semester} семестр</div>`;
  else if (altCount > 0 && disc.alternatives) altHtml = `<div class="card-alternatives-inline"><b>Альтернативы (${altCount}):</b> ${escapeHtml(disc.alternatives)}</div>`;

  let rightBadges = "";
  const foundGroup = Object.values(multiGroupsMap).find((list) => list.some((item) => item.id === disc.id));
  if (foundGroup && foundGroup.length > 1) {
    const partNum = foundGroup.findIndex((i) => i.id === disc.id) + 1;
    rightBadges += `<span class="card-multi-tag">🔗 Ч.${partNum}/${foundGroup.length}</span>`;
  }
  if (disc.duration) rightBadges += `<span class="card-duration-tag">⏱ ${escapeHtml(disc.duration)}</span>`;

  const balance = calculateHoursBalance(disc);
  if (balance.totalHours > 0 && !balance.isBalanced) rightBadges += `<span class="card-warn-tag">⚠️ ${balance.totalHours}≠${balance.expectedHours}ч</span>`;

  const zetLabel = disc.isPeElective
    ? `0 ЗЕТ (${balance.totalHours} ч.)`
    : (disc.isFtd ? `${rawZet} ЗЕТ (ФТД)` : `${rawZet} ЗЕТ`);

  card.innerHTML = `
    <div class="card-top">
      <div class="card-title">${disc.code ? `<span class="card-code">${escapeHtml(disc.code)}</span>` : ""}${escapeHtml(disc.title)}</div>
      <div class="card-controls-list">${controlsHtml}</div>
    </div>
    ${altHtml}
    <div class="card-bottom">
      <span class="card-zet-pill">${zetLabel}</span>
      <div class="card-badges-right">${rightBadges}</div>
    </div>`;

  card.addEventListener("mouseenter", (e) => {
    toggleMultiGroupHighlight(disc.id, true);
    showDisciplineTooltip(e, disc);
  });
  card.addEventListener("mouseleave", () => {
    toggleMultiGroupHighlight(disc.id, false);
    hideDisciplineTooltip();
  });
  card.addEventListener("mousemove", moveDisciplineTooltip);
  card.addEventListener("click", (e) => { e.stopPropagation(); openEditModal(disc.id); });
  card.addEventListener("dragstart", (e) => { draggedCardId = disc.id; card.classList.add("dragging"); hideDisciplineTooltip(); e.dataTransfer.setData("text/plain", disc.id); });
  card.addEventListener("dragend", () => { draggedCardId = null; card.classList.remove("dragging"); document.querySelectorAll(".drop-indicator").forEach((el) => el.remove()); });
  return card;
}

function drawAllArrows() {
  const svg = document.getElementById("arrows-svg");
  const canvas = document.getElementById("board-canvas");
  if (!svg || !canvas) return;

  svg.setAttribute("width", canvas.scrollWidth);
  svg.setAttribute("height", canvas.scrollHeight);
  svg.innerHTML = `
    <defs>
      <marker id="arrowhead-multi" markerWidth="6" markerHeight="5" refX="5" refY="2.5" orient="auto">
        <polygon points="0 0, 6 2.5, 0 5" fill="#7c3aed"/>
      </marker>
      <marker id="dot-multi" markerWidth="4" markerHeight="4" refX="2" refY="2">
        <circle cx="2" cy="2" r="1.6" fill="#7c3aed"/>
      </marker>
    </defs>`;

  const canvasRect = canvas.getBoundingClientRect();

  Object.entries(buildMultiCourseGroups()).forEach(([groupKey, group]) => {
    for (let i = 0; i < group.length - 1; i++) {
      const elA = document.querySelector(`.discipline-card[data-id="${group[i].id}"]`);
      const elB = document.querySelector(`.discipline-card[data-id="${group[i + 1].id}"]`);
      if (!elA || !elB) continue;

      const p = document.createElementNS(svg.namespaceURI, "path");
      p.setAttribute("d", buildConnectorPath(elA.getBoundingClientRect(), elB.getBoundingClientRect(), canvasRect));
      p.setAttribute("class", "multi-course-line");
      p.dataset.groupKey = groupKey;
      p.setAttribute("marker-start", "url(#dot-multi)");
      p.setAttribute("marker-end", "url(#arrowhead-multi)");
      svg.appendChild(p);
    }
  });
}

function toggleMultiGroupHighlight(discId, active) {
  const groups = buildMultiCourseGroups();
  const entry = Object.entries(groups).find(([, list]) => list.some((item) => item.id === discId));
  if (!entry) return;

  const [groupKey, list] = entry;
  list.forEach((item) => {
    document.querySelector(`.discipline-card[data-id="${item.id}"]`)?.classList.toggle("multi-highlight", active);
  });
  document.querySelectorAll(`.multi-course-line[data-group-key="${CSS.escape(groupKey)}"]`).forEach((line) => {
    line.classList.toggle("active-line", active);
  });
}


function showDisciplineTooltip(e, d) {
  const tooltip = document.getElementById("hover-tooltip");
  if (!tooltip) return;
  const controlsStr = (d.controls || []).map(getFullControlLabel).join(", ") || "Не указан";
  const b = calculateHoursBalance(d);
  tooltip.innerHTML = `
    <div class="tooltip-title">${d.code ? `[${escapeHtml(d.code)}] ` : ""}${escapeHtml(d.title)}</div>
    <div class="tooltip-row"><b>Семестр:</b> ${d.semester} | <b>Объём:</b> ${d.zet} ЗЕТ (${b.totalHours} ч.)</div>
    <div class="tooltip-row"><b>Контроль:</b> ${escapeHtml(controlsStr)}</div>
    ${d.department ? `<div class="tooltip-row"><b>Кафедра:</b> ${escapeHtml(d.department)}</div>` : ""}
    <div class="tooltip-sub"><b>Часы (7 видов):</b><br>Лек: <b>${b.lek}</b> | Лаб: <b>${b.lab}</b> | Прак: <b>${b.pr}</b> | КСР: <b>${b.ksr}</b> | КРП: <b>${b.krp}</b> | СР: <b>${b.sr}</b> | Контр: <b>${b.ctrl}</b></div>
    ${d.competencies ? `<div class="tooltip-sub"><b>Компетенции:</b> ${escapeHtml(d.competencies)}</div>` : ""}
    ${d.alternatives ? `<div class="tooltip-alternatives"><b>Альтернативы:</b> ${escapeHtml(d.alternatives)}</div>` : ""}
    ${d.cleanNotes ? `<div class="tooltip-sub">${escapeHtml(d.cleanNotes)}</div>` : ""}`;
  tooltip.classList.remove("hidden");
  moveDisciplineTooltip(e);
}

function moveDisciplineTooltip(e) {
  const t = document.getElementById("hover-tooltip");
  if (!t || t.classList.contains("hidden")) return;
  t.style.left = `${Math.max(10, Math.min(window.innerWidth - 400, e.clientX + 14))}px`;
  t.style.top = `${Math.max(10, Math.min(window.innerHeight - 220, e.clientY + 14))}px`;
}

function hideDisciplineTooltip() { document.getElementById("hover-tooltip")?.classList.add("hidden"); }

function renderGlobalSummary() {
  const mainDisciplines = state.disciplines.filter((d) => !d.isFtd);
  const ftdZet = state.disciplines.filter((d) => d.isFtd).reduce((s, d) => s + Number(d.zet || 0), 0);
  const totalZet = mainDisciplines.reduce((s, d) => s + Number(d.zet || 0), 0);

  const blockZet = { "Б1.О": 0, "Б1.В": 0, "Б1.В.ДВ": 0, "Б2": 0, "Б3": 0 };
  mainDisciplines.forEach((d) => { const b = getBlockCode(d.code); if (blockZet[b] !== undefined) blockZet[b] += Number(d.zet || 0); });

  document.getElementById("global-summary").innerHTML = `
    <span>Всего ЗЕТ: <strong>${totalZet}</strong></span>
    <span>Дисциплин: <strong>${mainDisciplines.length}</strong></span>
    <span class="summary-pill" style="background:#dbeafe">Б1.О: <b>${blockZet["Б1.О"]}</b></span>
    <span class="summary-pill" style="background:#dcfce7">Б1.В: <b>${blockZet["Б1.В"]}</b></span>
    <span class="summary-pill" style="background:#fef3c7">Б1.В.ДВ: <b>${blockZet["Б1.В.ДВ"]}</b></span>
    <span class="summary-pill" style="background:#f3e8ff">Б2: <b>${blockZet["Б2"]}</b></span>
    <span class="summary-pill" style="background:#ffe4e6">Б3: <b>${blockZet["Б3"]}</b></span>
    ${ftdZet > 0 ? `<span class="summary-pill" style="background:#f1f5f9;border-style:dashed">ФТД (вне суммы): <b>${ftdZet}</b></span>` : ""}`;
}


function setupColumnDropZone(bodyEl, targetSemester) {
  bodyEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!draggedCardId) return;
    document.querySelectorAll(".drop-indicator").forEach((el) => el.remove());
    const cards = [...bodyEl.querySelectorAll(".discipline-card:not(.dragging)")];
    const afterElement = cards.reduce((closest, child) => {
      const box = child.getBoundingClientRect(), offset = e.clientY - box.top - box.height / 2;
      return (offset < 0 && offset > closest.offset) ? { offset, element: child } : closest;
    }, { offset: Number.NEGATIVE_INFINITY, element: null }).element;
    const ind = document.createElement("div"); ind.className = "drop-indicator";
    afterElement ? bodyEl.insertBefore(ind, afterElement) : bodyEl.appendChild(ind);
  });

  bodyEl.addEventListener("drop", (e) => {
    e.preventDefault();
    document.querySelectorAll(".drop-indicator").forEach((el) => el.remove());
    if (!draggedCardId) return;
    pushHistory();
    const cards = [...bodyEl.querySelectorAll(".discipline-card:not(.dragging)")];
    const afterElement = cards.reduce((closest, child) => {
      const box = child.getBoundingClientRect(), offset = e.clientY - box.top - box.height / 2;
      return (offset < 0 && offset > closest.offset) ? { offset, element: child } : closest;
    }, { offset: Number.NEGATIVE_INFINITY, element: null }).element;

    const movedDisc = state.disciplines.find((d) => d.id === draggedCardId);
    if (!movedDisc) return;
    const remaining = state.disciplines.filter((d) => d.id !== draggedCardId);
    const targetList = remaining.filter((d) => d.semester === targetSemester).sort((a, b) => a.order - b.order);
    let insertIndex = afterElement ? targetList.findIndex((d) => d.id === afterElement.dataset.id) : targetList.length;
    if (insertIndex === -1) insertIndex = targetList.length;

    movedDisc.semester = targetSemester;
    targetList.splice(insertIndex, 0, movedDisc);
    targetList.forEach((item, idx) => { item.order = idx; });
    state.disciplines = [...remaining.filter((d) => d.semester !== targetSemester), ...targetList];
    renderApp();
  });
}

function buildConnectorPath(rA, rB, cR) {
  const x1 = rA.right - cR.left, y1 = rA.top + rA.height / 2 - cR.top, x2 = rB.left - cR.left - 2, y2 = rB.top + rB.height / 2 - cR.top;
  const dx = Math.max(30, (x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function setModalControls(list = []) { document.querySelectorAll('#field-controls-group input[name="ctrl_type"]').forEach((cb) => { cb.checked = list.includes(cb.value); }); }
function getModalControls() { return Array.from(document.querySelectorAll('#field-controls-group input[name="ctrl_type"]:checked')).map((cb) => cb.value); }

function populateModalSelects() {
  const semSel = document.getElementById("field-semester");
  semSel.innerHTML = Array.from({ length: state.semesterCount }, (_, i) => `<option value="${i + 1}">Семестр ${i + 1}</option>`).join("");
}

function updateModalHoursCheck() {
  const b = calculateHoursBalance({
    zet: Number(document.getElementById("field-zet").value || 0),
    hoursLek: Number(document.getElementById("field-h-lek").value || 0), hoursLab: Number(document.getElementById("field-h-lab").value || 0),
    hoursPr: Number(document.getElementById("field-h-pr").value || 0), hoursKsr: Number(document.getElementById("field-h-ksr").value || 0),
    hoursKrp: Number(document.getElementById("field-h-krp").value || 0), hoursSr: Number(document.getElementById("field-h-sr").value || 0),
    hoursControl: Number(document.getElementById("field-h-ctrl").value || 0)
  });
  const h = document.getElementById("hours-check-hint");
  h.className = b.isBalanced ? "hours-hint ok" : "hours-hint warn";
  h.innerHTML = b.isBalanced ? `✅ Часы сходятся: <b>${b.totalHours} ч.</b>` : `⚠️ Сумма 7 видов часов: <b>${b.totalHours} ч.</b> вместо <b>${b.expectedHours} ч.</b>`;
}

function openCreateModal() {
  populateModalSelects();
  document.getElementById("modal-title").textContent = "Новая дисциплина";
  document.getElementById("field-id").value = "";
  document.getElementById("field-title").value = "";
  document.getElementById("field-code").value = "";
  document.getElementById("field-semester").value = "1";
  document.getElementById("field-zet").value = "3";
  setModalControls(["credit"]);
  document.getElementById("field-duration").value = "";
  document.getElementById("field-color").value = "#dbeafe";
  ["lek", "lab", "pr", "ksr", "krp", "sr", "ctrl"].forEach((k) => {
    document.getElementById(`field-h-${k}`).value = "0";
  });
  document.getElementById("field-department").value = "";
  document.getElementById("field-competencies").value = "";
  document.getElementById("field-indicators").value = "";
  document.getElementById("field-alternatives").value = "";
  document.getElementById("field-notes").value = "";
  document.getElementById("field-is-ftd").checked = false;
  document.getElementById("btn-delete-discipline").classList.add("hidden");
  updateModalHoursCheck();
  document.getElementById("discipline-modal").classList.remove("hidden");
}

function openEditModal(id) {
  const disc = state.disciplines.find((d) => d.id === id);
  if (!disc) return;
  populateModalSelects();
  document.getElementById("modal-title").textContent = "Редактировать дисциплину";
  document.getElementById("field-id").value = disc.id;
  document.getElementById("field-title").value = disc.title;
  document.getElementById("field-code").value = disc.code || "";
  document.getElementById("field-semester").value = disc.semester;
  document.getElementById("field-zet").value = disc.zet;
  setModalControls(disc.controls || []);
  document.getElementById("field-duration").value = disc.duration || "";
  document.getElementById("field-color").value = disc.color || "#dbeafe";
  document.getElementById("field-h-lek").value = disc.hoursLek || 0;
  document.getElementById("field-h-lab").value = disc.hoursLab || 0;
  document.getElementById("field-h-pr").value = disc.hoursPr || 0;
  document.getElementById("field-h-ksr").value = disc.hoursKsr || 0;
  document.getElementById("field-h-krp").value = disc.hoursKrp || 0;
  document.getElementById("field-h-sr").value = disc.hoursSr || 0;
  document.getElementById("field-h-ctrl").value = disc.hoursControl || 0;
  document.getElementById("field-department").value = disc.department || "";
  document.getElementById("field-competencies").value = disc.competencies || "";
  document.getElementById("field-indicators").value = disc.indicators || "";
  document.getElementById("field-alternatives").value = disc.alternatives || "";
  document.getElementById("field-notes").value = disc.cleanNotes || "";
  document.getElementById("field-is-ftd").checked = Boolean(disc.isFtd);
  document.getElementById("btn-delete-discipline").classList.remove("hidden");
  updateModalHoursCheck();
  document.getElementById("discipline-modal").classList.remove("hidden");
}

function closeModal() { document.getElementById("discipline-modal").classList.add("hidden"); }
function escapeHtml(t) { const d = document.createElement("div"); d.textContent = t || ""; return d.innerHTML; }

function handleFileImport(e) {
  const file = e.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const content = ev.target.result; pushHistory();
      state = (file.name.endsWith(".plx") || file.name.endsWith(".xml") || content.trim().startsWith("<?xml"))
        ? parsePlxXml(content) : prepareStateObject(JSON.parse(content));
      renderApp();
    } catch (err) { alert("Ошибка импорта: " + err.message); }
  };
  reader.readAsText(file, file.name.endsWith(".json") ? "utf-8" : "utf-16");
  e.target.value = "";
}

function exportCsv() {
  const header = ["Семестр", "Код", "Дисциплина", "ЗЕТ", "Контроль", "Лекции", "Лабы", "Практики", "КСР", "КРП", "СР", "Контроль (ч)", "Кафедра"];
  const rows = state.disciplines.slice().sort((a, b) => a.semester - b.semester || a.order - b.order).map((d) => [
    d.semester, `"${(d.code || "").replace(/"/g, '""')}"`, `"${d.title.replace(/"/g, '""')}"`, String(d.zet).replace(".", ","),
    `"${(d.controls || []).map(getFullControlLabel).join(", ")}"`,
    d.hoursLek, d.hoursLab, d.hoursPr, d.hoursKsr, d.hoursKrp, d.hoursSr, d.hoursControl, `"${(d.department || "").replace(/"/g, '""')}"`
  ]);
  const blob = new Blob(["\uFEFF" + [header, ...rows].map((r) => r.join(";")).join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "Учебный_план.csv"; a.click();
}

async function exportVisualXlsx() {
  if (typeof ExcelJS === "undefined") {
    alert("Не найден файл exceljs.min.js!");
    return;
  }

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Визуальная схема", {
    views: [{ state: "frozen", ySplit: 2 }]
  });

  const sems = state.semesterCount;

  // 1. Заголовок плана в 1-й строке
  ws.mergeCells(1, 1, 1, sems);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = state.planTitle || "Учебный план";
  titleCell.font = { name: "Calibri", size: 14, bold: true, color: { argb: "FF0F172A" } };
  titleCell.alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(1).height = 28;

  // 2. Шапка семестров во 2-й строке
  const headerRow = ws.getRow(2);
  headerRow.height = 32;
  const semLists = [];
  let maxUnits = 0;

  for (let s = 1; s <= sems; s++) {
    const list = state.disciplines
      .filter((d) => d.semester === s)
      .sort((a, b) => a.order - b.order)
      .map((d) => ({
        ...d,
        units: d.isPeElective ? 1 : Math.max(1, Math.round(Number(d.zet || 1)))
      }));

    const colUnits = list.reduce((sum, item) => sum + item.units, 0);
    if (colUnits > maxUnits) maxUnits = colUnits;
    semLists.push(list);

    const semZet = list.filter((d) => !d.isFtd).reduce((sum, d) => sum + Number(d.zet || 0), 0);
    const cell = headerRow.getCell(s);
    cell.value = `Семестр ${s}\n(${semZet} ЗЕТ)`;
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = {
      top: { style: "thin", color: { argb: "FF64748B" } },
      bottom: { style: "thin", color: { argb: "FF64748B" } },
      left: { style: "thin", color: { argb: "FF64748B" } },
      right: { style: "thin", color: { argb: "FF64748B" } }
    };
    ws.getColumn(s).width = 30;
  }

  // 3. Задаём высоту строк (1 строка = 1 условный ЗЕТ = 24 pt)
  const startRow = 3;
  for (let r = 0; r < maxUnits; r++) {
    ws.getRow(startRow + r).height = 24;
  }

  // 4. Заполняем и объединяем ячейки по высоте ЗЕТ + красим в цвета карточек
  semLists.forEach((list, colIdx) => {
    const colNum = colIdx + 1;
    let cursor = 0;

    list.forEach((d) => {
      const topRow = startRow + cursor;
      const bottomRow = topRow + d.units - 1;

      if (d.units > 1) {
        ws.mergeCells(topRow, colNum, bottomRow, colNum);
      }

      const cell = ws.getCell(topRow, colNum);
      const ctrls = (d.controls || []).map(getShortControlLabel).join(", ");
      const zetText = d.isPeElective ? "0 ЗЕТ (Физ-ра)" : `${d.zet} ЗЕТ${d.isFtd ? " (ФТД)" : ""}`;
      const prefix = d.code ? `[${d.code}] ` : "";

      cell.value = `${prefix}${d.title}\n${zetText}${ctrls ? ` | ${ctrls}` : ""}`;

      const hexBg = (d.color || "#dbeafe").replace("#", "").toUpperCase();
      const fgHex = getContrastTextColor(`#${hexBg}`) === "#ffffff" ? "FFFFFFFF" : "FF0F172A";

      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: `FF${hexBg}` } };
      cell.font = { name: "Calibri", size: 10, bold: false, color: { argb: fgHex } };
      cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };

      // Рамка вокруг объединённого блока
      for (let rr = topRow; rr <= bottomRow; rr++) {
        ws.getCell(rr, colNum).border = {
          top: rr === topRow ? { style: "thin", color: { argb: "FF64748B" } } : undefined,
          bottom: rr === bottomRow ? { style: "thin", color: { argb: "FF64748B" } } : undefined,
          left: { style: "thin", color: { argb: "FF64748B" } },
          right: { style: "thin", color: { argb: "FF64748B" } }
        };
      }

      cursor += d.units;
    });
  });

  // 5. Скачиваем готовый .xlsx
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${(state.planTitle || "Учебный_план").slice(0, 50)}.xlsx`;
  a.click();
}

document.addEventListener("DOMContentLoaded", () => {
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      undoAction();
    }
  });
  try { const s = sessionStorage.getItem(STORAGE_KEY); if (s) state = prepareStateObject(JSON.parse(s)); } catch {}
  document.getElementById("btn-undo").addEventListener("click", undoAction);
  document.getElementById("btn-reset-plan").addEventListener("click", () => { if (confirm("Сбросить план?")) { pushHistory(); state = createEmptyState(8); renderApp(); } });
  document.getElementById("btn-load-file").addEventListener("click", () => document.getElementById("file-input").click());
  document.getElementById("file-input").addEventListener("change", handleFileImport);
  document.getElementById("btn-save-json").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "plan.json"; a.click();
  });
  document.getElementById("btn-export-xlsx").addEventListener("click", exportCsv);
  document.getElementById("btn-export-visual-xlsx")?.addEventListener("click", exportVisualXlsx);
  document.getElementById("btn-add-discipline").addEventListener("click", openCreateModal);
  document.getElementById("btn-close-modal").addEventListener("click", closeModal);
  document.getElementById("btn-cancel-modal").addEventListener("click", closeModal);
  document.getElementById("btn-sem-minus").addEventListener("click", () => { if (state.semesterCount > 1) { state.semesterCount--; renderApp(); } });
  document.getElementById("btn-sem-plus").addEventListener("click", () => { if (state.semesterCount < 14) { state.semesterCount++; renderApp(); } });
  document.getElementById("filter-block").addEventListener("change", (e) => { selectedBlockFilter = e.target.value; renderApp(); });
  document.getElementById("search-input").addEventListener("input", (e) => { searchQuery = e.target.value.trim(); renderApp(); });
  document.getElementById("zet-scale").addEventListener("input", (e) => { state.zetScale = Number(e.target.value); renderApp(); });
  document.getElementById("plan-title").addEventListener("input", (e) => { state.planTitle = e.target.value; saveToSessionStorage(); });
  document.getElementById("height-mode")?.addEventListener("change", (e) => {
    heightMode = e.target.value;
    const scaleInput = document.getElementById("zet-scale");
    const compactChk = document.getElementById("chk-compact-large");
    if (scaleInput) scaleInput.disabled = heightMode === "auto";
    if (compactChk) compactChk.disabled = heightMode === "auto";
    renderApp();
  });
  document.getElementById("field-code")?.addEventListener("input", (e) => {
    const val = e.target.value.trim().toUpperCase();
    const ftdChk = document.getElementById("field-is-ftd");
    const colorInp = document.getElementById("field-color");
    if (val.startsWith("ФТД")) {
      ftdChk.checked = true;
      colorInp.value = "#f1f5f9";
    } else if (val.startsWith("Б1") || val.startsWith("Б2") || val.startsWith("Б3")) {
      ftdChk.checked = false;
      colorInp.value = getStandardBlockColor(val);
    }
  });


  ["field-zet", "field-h-lek", "field-h-lab", "field-h-pr", "field-h-ksr", "field-h-krp", "field-h-sr", "field-h-ctrl"].forEach((id) => {
    document.getElementById(id)?.addEventListener("input", updateModalHoursCheck);
  });

  document.getElementById("discipline-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const zetVal = Number(document.getElementById("field-zet").value);
    if (zetVal < 0) return;
    pushHistory();
    const id = document.getElementById("field-id").value, semester = Number(document.getElementById("field-semester").value);
    const alts = document.getElementById("field-alternatives").value.trim();
    const data = {
      title: document.getElementById("field-title").value.trim(), code: document.getElementById("field-code").value.trim(),
      semester, zet: zetVal, 
      isFtd: document.getElementById("field-is-ftd").checked,
      controls: getModalControls(), duration: document.getElementById("field-duration").value.trim(),
      color: document.getElementById("field-color").value, 
      hoursLek: Number(document.getElementById("field-h-lek").value || 0), hoursLab: Number(document.getElementById("field-h-lab").value || 0),
      hoursPr: Number(document.getElementById("field-h-pr").value || 0), hoursKsr: Number(document.getElementById("field-h-ksr").value || 0),
      hoursKrp: Number(document.getElementById("field-h-krp").value || 0), hoursSr: Number(document.getElementById("field-h-sr").value || 0),
      hoursControl: Number(document.getElementById("field-h-ctrl").value || 0),
      department: document.getElementById("field-department").value.trim(), competencies: document.getElementById("field-competencies").value.trim(),
      indicators: document.getElementById("field-indicators").value.trim(), alternatives: alts, alternativesCount: computeAlternativesCount(alts),
      cleanNotes: document.getElementById("field-notes").value.trim()
    };
    if (id) { const idx = state.disciplines.findIndex((d) => String(d.id) === String(id)); if (idx !== -1) state.disciplines[idx] = { ...state.disciplines[idx], ...data }; }
    else { data.order = state.disciplines.filter((d) => d.semester === semester).length; state.disciplines.push({ id: generateId("d"), ...data }); }
    closeModal(); renderApp();
  });

  document.getElementById("btn-delete-discipline").addEventListener("click", () => {
    const id = document.getElementById("field-id").value;
    if (!id || !confirm("Удалить?")) return;
    pushHistory(); state.disciplines = state.disciplines.filter((d) => d.id !== id);
    closeModal(); renderApp();
  });

  window.addEventListener("resize", () => requestAnimationFrame(drawAllArrows));

  const titleInput = document.getElementById("field-title");
  const titleDatalist = document.getElementById("existing-titles-list");

  titleInput.addEventListener("input", () => {
    const val = titleInput.value.trim();
    const normVal = normalizeCourseTitle(val);
    titleDatalist.innerHTML = "";

    // С 5-го символа показываем подсказки из существующих дисциплин
    if (val.length >= 5) {
      const seen = new Set();
      state.disciplines.forEach((d) => {
        if (!d.title || seen.has(d.title)) return;
        if (d.title.toLowerCase().includes(val.toLowerCase())) {
          seen.add(d.title);
          const opt = document.createElement("option");
          opt.value = d.title;
          if (d.code) opt.label = `Код: ${d.code}`;
          titleDatalist.appendChild(opt);
        }
      });
    }

    // При полном совпадении названия подставляем код, цвет и кафедру
    if (normVal.length >= 3) {
      const exactMatch = state.disciplines.find(
        (d) => normalizeCourseTitle(d.title) === normVal && d.id !== document.getElementById("field-id").value
      );
      if (exactMatch) {
        const codeField = document.getElementById("field-code");
        if (exactMatch.code && !codeField.value.trim()) codeField.value = exactMatch.code;
        if (exactMatch.color) document.getElementById("field-color").value = exactMatch.color;
        const deptField = document.getElementById("field-department");
        if (exactMatch.department && !deptField.value.trim()) deptField.value = exactMatch.department;
      }
    }
  });

  renderApp();
});
