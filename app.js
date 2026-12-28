(() => {
  "use strict";

  const STORAGE_KEY = "erp_quiz_state_v1";
  const STATE_VERSION = 2;
  const THEME_KEY = "erp_quiz_theme_v1";
  const LETTERS = ["A", "B", "C", "D"];
  const QUESTIONS = (Array.isArray(window.ERP_QUESTIONS) ? window.ERP_QUESTIONS : []).map((q) => ({
    ...q,
    source: q.source || "orig",
  }));

  function sourceLabel(q) {
    return q.source === "A011" ? `A011 #${q.sourceNo}` : `原題庫 #${q.id}`;
  }

  function sourceShortName(src) {
    return src === "A011" ? "CERPS A011" : "原題庫";
  }

  // ---- Duplicate detection (normalized prompt text + normalized options) ----
  function normalizeText(s) {
    return String(s || "")
      .replace(/Workflow ERP GP/gi, "Workflow ERP")
      .replace(/WF ERP GP/gi, "Workflow ERP")
      .replace(/[\s？?！!。，,、；;：:（）()「」『』【】\[\]'"\-_.]/g, "")
      .toLowerCase();
  }

  function questionSignature(item) {
    const qNorm = normalizeText(item.q);
    const optsNorm = (item.options || []).map(normalizeText).sort().join("|");
    return `${qNorm}::${optsNorm}`;
  }

  function buildDuplicateInfo(list) {
    const firstMap = new Map();
    const groups = new Map();
    const dupIds = new Set();
    for (const item of list) {
      const key = questionSignature(item);
      if (!groups.has(key)) {
        groups.set(key, [item.id]);
        firstMap.set(key, item.id);
      } else {
        groups.get(key).push(item.id);
        dupIds.add(item.id);
      }
    }
    return { groups, dupIds };
  }

  const globalDupInfo = buildDuplicateInfo(QUESTIONS);
  const dupGroups = globalDupInfo.groups;
  const duplicateIds = globalDupInfo.dupIds;
  const byId = new Map(QUESTIONS.map((q) => [q.id, q]));
  const categories = [...new Set(QUESTIONS.map((q) => q.category))];
  const origCount = QUESTIONS.filter((q) => q.source === "orig").length;
  const a011Count = QUESTIONS.filter((q) => q.source === "A011").length;

  // ---- Persistent state ----
  function defaultState() {
    return {
      version: STATE_VERSION,
      // history[id] = { correct: number, wrong: number, lastChoice: "A"|..., lastCorrect: boolean, ts: number }
      history: {},
      // wrongIds: starts empty for every user — only personal wrong answers are added automatically
      wrongIds: [],
      bookmarks: [],
      streak: 0,
      bestStreak: 0,
      lastSeqIndex: 0,
      opts: {
        source: "ALL",
        category: "ALL",
        dedup: false,
        shuffleOptions: false,
        autoNext: false,
      },
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const history = parsed.history || {};
      let wrongIds = Array.isArray(parsed.wrongIds) ? parsed.wrongIds : [];
      // Migrate v1 -> v2: remove pre-seeded origWrong items unless this user actually got them wrong
      if (!parsed.version || parsed.version < 2) {
        wrongIds = wrongIds.filter((id) => {
          const q = byId.get(id);
          if (q?.origWrong) {
            const h = history[id];
            return Boolean(h && h.wrong > 0);
          }
          return true;
        });
      }
      return {
        ...defaultState(),
        ...parsed,
        version: STATE_VERSION,
        opts: { ...defaultState().opts, ...(parsed.opts || {}) },
        history,
        wrongIds,
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage quota errors
    }
  }

  // ---- Active Session ----
  let session = null;
  let timerInterval = null;
  let autoNextTimeout = null;
  let bankStatusFilter = "all";
  let resultFilter = "all";
  let lastExamResult = null;

  // ---- DOM helper ----
  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2000);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[c]);
  }

  // ---- Theme ----
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY) ||
      (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    document.documentElement.setAttribute("data-theme", saved);
  }
  function toggleTheme() {
    const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", cur);
    localStorage.setItem(THEME_KEY, cur);
  }

  // ---- View Switching ----
  function switchView(name) {
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    document.querySelectorAll(".nav-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.view === name);
    });
    const map = { dashboard: "viewDashboard", quiz: "viewQuiz", result: "viewResult", bank: "viewBank" };
    $(map[name]).classList.add("active");
    $("btnOpenMap").classList.toggle("hidden", name !== "quiz");
    if (name !== "quiz") {
      stopTimer();
      clearTimeout(autoNextTimeout);
      closeDrawer();
    }
    if (name === "dashboard") renderDashboard();
    if (name === "bank") renderBank();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  // ---- Utilities ----
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function canShuffleOptions(q) {
    const badRe = /以上皆|皆正確|皆非|皆是|都是|都不是|下列皆|以上方式/;
    return !q.options.some((opt) => badRe.test(opt));
  }

  function buildOptionOrder(q, allowShuffle) {
    const base = [0, 1, 2, 3];
    if (allowShuffle && canShuffleOptions(q)) return shuffle(base);
    return base;
  }

  function getFilteredPool(overrideCategory, overrideSource, overrideDedup) {
    const cat = overrideCategory ?? state.opts.category;
    const src = overrideSource ?? state.opts.source;
    const dedup = overrideDedup ?? state.opts.dedup;
    const base = QUESTIONS.filter((q) => {
      if (src !== "ALL" && q.source !== src) return false;
      if (cat !== "ALL" && q.category !== cat) return false;
      return true;
    });
    if (!dedup) return base;
    const info = buildDuplicateInfo(base);
    return base.filter((q) => !info.dupIds.has(q.id));
  }

  function getSourcePool(src) {
    return src === "ALL" ? QUESTIONS : QUESTIONS.filter((q) => q.source === src);
  }

  function getAnswerStats() {
    let answered = 0;
    let correct = 0;
    let totalAttempts = 0;
    let totalCorrectAttempts = 0;
    const pool = getFilteredPool("ALL", "ALL", false);
    for (const q of pool) {
      const h = state.history[q.id];
      if (h && (h.correct + h.wrong > 0)) {
        answered++;
        if (h.lastCorrect) correct++;
        totalAttempts += h.correct + h.wrong;
        totalCorrectAttempts += h.correct;
      }
    }
    return {
      total: pool.length,
      answered,
      correct,
      acc: answered ? Math.round((correct / answered) * 100) : null,
      attemptAcc: totalAttempts ? Math.round((totalCorrectAttempts / totalAttempts) * 100) : null,
    };
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  // ---- Populate Category & Source Selects ----
  function initSelects() {
    const srcOpts =
      `<option value="ALL">全部題庫 (${QUESTIONS.length})</option>` +
      `<option value="orig">原題庫 (${origCount})</option>` +
      `<option value="A011">CERPS A011 (${a011Count})</option>`;
    $("filterSource").innerHTML = srcOpts;
    $("bankSource").innerHTML = srcOpts;
    $("filterSource").value = state.opts.source || "ALL";
    $("bankSource").value = state.opts.source || "ALL";

    const opts = categories.map((c) => {
      const n = QUESTIONS.filter((q) => q.category === c).length;
      return `<option value="${escapeHtml(c)}">${escapeHtml(c)} (${n})</option>`;
    }).join("");
    $("filterCategory").innerHTML = `<option value="ALL">全部模組 (${QUESTIONS.length})</option>` + opts;
    $("bankCategory").innerHTML = `<option value="ALL">全部模組 (${QUESTIONS.length})</option>` + opts;
    $("filterCategory").value = state.opts.category;
    $("optDedup").checked = state.opts.dedup;
    $("optShuffleOptions").checked = state.opts.shuffleOptions;
    $("optAutoNext").checked = state.opts.autoNext;
    $("bankDedup").checked = state.opts.dedup;
  }

  function updateHeaderStats() {
    const st = getAnswerStats();
    $("miniAnswered").textContent = `${st.answered}/${st.total}`;
    $("miniAccuracy").textContent = st.acc === null ? "--%" : `${st.acc}%`;
    const streakEl = $("miniStreak");
    if (state.streak >= 2) {
      streakEl.textContent = `🔥 ${state.streak}`;
      streakEl.classList.remove("hidden");
    } else {
      streakEl.classList.add("hidden");
    }
    const uniqueCount = QUESTIONS.length - duplicateIds.size;
    $("brandSub").textContent = state.opts.dedup
      ? `去重後 ${uniqueCount} 題`
      : `${QUESTIONS.length} 題（含 ${duplicateIds.size} 重複）`;
  }

  // ---- Dashboard ----
  function renderDashboard() {
    updateHeaderStats();
    const st = getAnswerStats();
    const filtered = getFilteredPool();
    const srcPool = getSourcePool(state.opts.source || "ALL");
    const srcDupCount = buildDuplicateInfo(srcPool).dupIds.size;
    const uniqueInSrc = srcPool.length - srcDupCount;

    $("kpiTotal").textContent = state.opts.dedup ? uniqueInSrc : srcPool.length;
    $("kpiDupInfo").textContent = state.opts.dedup
      ? `已隱藏 ${srcDupCount} 題重複題`
      : `內含 ${srcDupCount} 題重複題`;
    $("kpiAnswered").textContent = st.answered;
    $("kpiProgressPct").textContent = `進度 ${st.total ? Math.round((st.answered / st.total) * 100) : 0}%`;
    $("kpiAccuracy").textContent = st.acc === null ? "--%" : `${st.acc}%`;
    $("kpiCorrectCount").textContent = `最近答對 ${st.correct} 題`;
    $("kpiWrong").textContent = state.wrongIds.length;
    $("kpiBookmarked").textContent = `收藏 ${state.bookmarks.length} 題`;

    $("filteredCountHint").textContent = `目前條件符合 ${filtered.length} 題`;
    $("modeWrongDesc").textContent = state.wrongIds.length
      ? `目前有 ${state.wrongIds.length} 題個人錯題待複習。`
      : "目前沒有錯題！只有你在本裝置答錯的題目會收進來。";
    $("modeBookmarkDesc").textContent = state.bookmarks.length
      ? `已收藏 ${state.bookmarks.length} 道重點題目。`
      : "點擊答題畫面右上角星號即可收藏。";

    if (state.lastSeqIndex > 0 && state.lastSeqIndex < filtered.length) {
      $("btnResume").textContent = `繼續順序刷題（第 ${state.lastSeqIndex + 1} 題）`;
    } else {
      $("btnResume").textContent = "開始順序刷題";
    }

    // Category accuracy bars
    const barsEl = $("catBars");
    barsEl.innerHTML = categories.map((cat) => {
      const list = QUESTIONS.filter((q) => q.category === cat);
      const ans = list.filter((q) => state.history[q.id]).length;
      const cor = list.filter((q) => state.history[q.id]?.lastCorrect).length;
      const pct = list.length ? Math.round((ans / list.length) * 100) : 0;
      const acc = ans ? `${Math.round((cor / ans) * 100)}% 正確` : "尚未作答";
      return `
        <button class="cat-bar-item" data-cat="${escapeHtml(cat)}" type="button">
          <div class="cat-bar-top">
            <strong>${escapeHtml(cat)}</strong>
            <span>${ans}/${list.length} 題 · ${acc}</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width:${pct}%"></div>
          </div>
        </button>
      `;
    }).join("");

    barsEl.querySelectorAll(".cat-bar-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cat = btn.dataset.cat;
        state.opts.category = cat;
        $("filterCategory").value = cat;
        saveState();
        startSession("sequential");
      });
    });
  }

  // ---- Start Quiz Session ----
  function startSession(mode, customIds = null, startIndex = 0, examConfig = null) {
    let items = [];
    if (Array.isArray(customIds)) {
      items = customIds.map((id) => byId.get(id)).filter(Boolean);
    } else if (mode === "wrong") {
      items = state.wrongIds.map((id) => byId.get(id)).filter(Boolean);
    } else if (mode === "bookmarks") {
      items = state.bookmarks.map((id) => byId.get(id)).filter(Boolean);
    } else if (mode === "origWrong") {
      items = QUESTIONS.filter((q) => q.origWrong);
    } else {
      items = getFilteredPool();
      if (mode === "random" || mode === "exam") {
        items = shuffle(items);
      }
      if (mode === "exam" && examConfig) {
        const n = Math.min(examConfig.count, items.length);
        items = items.slice(0, n);
      }
    }

    if (!items.length) {
      showToast(mode === "wrong" ? "目前沒有錯題可複習！" : mode === "bookmarks" ? "尚未收藏任何題目！" : "目前篩選條件下沒有題目");
      return;
    }

    const modeLabels = {
      sequential: "順序刷題",
      random: "隨機刷題",
      study: "背題模式",
      wrong: "錯題複習",
      bookmarks: "我的收藏",
      origWrong: "原卷錯題",
      exam: "模擬測驗",
    };

    const optOrder = {};
    for (const q of items) {
      optOrder[q.id] = buildOptionOrder(q, state.opts.shuffleOptions);
    }

    let safeIdx = Math.max(0, Math.min(startIndex, items.length - 1));
    if (mode === "sequential" && startIndex === 0 && !customIds && state.lastSeqIndex > 0 && state.lastSeqIndex < items.length) {
      safeIdx = state.lastSeqIndex;
    }

    session = {
      mode,
      label: modeLabels[mode] || "刷題",
      isCustom: Array.isArray(customIds),
      ids: items.map((q) => q.id),
      index: safeIdx,
      answers: {},       // id -> chosen original letter ("A"|"B"|"C"|"D")
      revealed: {},      // id -> boolean (for manual reveal or study mode)
      optOrder,          // id -> [origIdx0, origIdx1, origIdx2, origIdx3]
      startedAt: Date.now(),
      timeLimitSec: mode === "exam" && examConfig ? examConfig.minutes * 60 : 0,
      remainingSec: mode === "exam" && examConfig ? examConfig.minutes * 60 : 0,
    };

    switchView("quiz");
    if (session.mode === "exam" && session.timeLimitSec > 0) {
      startTimer();
    }
    renderQuestion();
  }

  function startTimer() {
    stopTimer();
    const timerEl = $("quizTimer");
    timerEl.classList.remove("hidden", "urgent");
    timerEl.textContent = formatTime(session.remainingSec);
    timerInterval = setInterval(() => {
      session.remainingSec--;
      timerEl.textContent = formatTime(session.remainingSec);
      if (session.remainingSec <= 60) timerEl.classList.add("urgent");
      if (session.remainingSec <= 0) {
        stopTimer();
        showToast("時間到，自動交卷！");
        submitExam();
      }
    }, 1000);
  }
  function stopTimer() {
    clearInterval(timerInterval);
    timerInterval = null;
    $("quizTimer").classList.add("hidden");
  }

  // ---- Render Active Question ----
  function renderQuestion() {
    if (!session) return;
    const id = session.ids[session.index];
    const q = byId.get(id);
    const total = session.ids.length;
    const isExam = session.mode === "exam";
    const isStudy = session.mode === "study";
    const chosen = session.answers[id] || null;
    const showAns = !isExam && (isStudy || chosen !== null || Boolean(session.revealed[id]));

    if (session.mode === "sequential" && !session.isCustom) {
      state.lastSeqIndex = session.index;
      saveState();
    }

    $("quizModeBadge").textContent = session.label;
    $("quizCounter").textContent = `${session.index + 1} / ${total}`;
    $("quizProgressFill").style.width = `${((session.index + 1) / total) * 100}%`;
    $("btnSubmitExam").classList.toggle("hidden", !isExam);
    $("btnToggleAnswer").classList.toggle("hidden", isExam || isStudy);
    $("btnToggleAnswer").textContent = showAns && !chosen ? "隱藏答案" : "看答案";

    $("qOriginalId").textContent = `#${q.id}`;
    $("qSourceTag").textContent = sourceLabel(q);
    $("qCategory").textContent = q.category;

    const group = dupGroups.get(questionSignature(q)) || [];
    const dupTag = $("qDupTag");
    if (group.length > 1) {
      const others = group.filter((x) => x !== q.id).map((x) => `#${x}`).join("、");
      dupTag.textContent = `同題 ${others}`;
      dupTag.classList.remove("hidden");
    } else {
      dupTag.classList.add("hidden");
    }

    const starred = state.bookmarks.includes(q.id);
    $("btnStar").classList.toggle("active", starred);
    $("btnStar").querySelector(".star-icon").textContent = starred ? "★" : "☆";
    $("btnStar").querySelector(".star-label").textContent = starred ? "已收藏" : "收藏";

    $("qText").textContent = q.q;

    const noteEl = $("qNote");
    if (q.note) {
      noteEl.textContent = `備註：${q.note}`;
      noteEl.classList.remove("hidden");
    } else {
      noteEl.classList.add("hidden");
    }

    // Options
    const order = session.optOrder[q.id] || [0, 1, 2, 3];
    const listEl = $("optionsList");
    listEl.innerHTML = order.map((origIdx, dispIdx) => {
      const origLetter = LETTERS[origIdx];
      const dispLetter = LETTERS[dispIdx];
      const text = q.options[origIdx];
      const isSelected = chosen === origLetter;
      const isCorrectOpt = q.ans === origLetter;

      let cls = "option-btn";
      let mark = "";
      if (isExam) {
        if (isSelected) cls += " selected";
      } else if (showAns) {
        if (isCorrectOpt) {
          cls += " correct";
          mark = "✓ 正解";
        } else if (isSelected && !isCorrectOpt) {
          cls += " wrong";
          mark = "✗ 誤選";
        }
      }

      const disabled = (!isExam && chosen !== null) ? "disabled" : "";
      return `
        <button class="${cls}" data-orig-letter="${origLetter}" data-disp-letter="${dispLetter}" type="button" ${disabled}>
          <span class="option-key">${dispLetter}</span>
          <span class="option-text">${escapeHtml(text)}</span>
          <span class="option-mark">${mark}</span>
        </button>
      `;
    }).join("");

    listEl.querySelectorAll(".option-btn").forEach((btn) => {
      btn.addEventListener("click", () => handleSelect(btn.dataset.origLetter));
    });

    // Feedback banner
    const fb = $("feedbackBanner");
    if (!isExam && chosen !== null) {
      const ok = chosen === q.ans;
      const ansDispIdx = order.indexOf(LETTERS.indexOf(q.ans));
      const ansDispLetter = LETTERS[ansDispIdx];
      fb.className = `feedback-banner ${ok ? "ok" : "err"}`;
      fb.innerHTML = ok
        ? `<span>回答正確！答案是 ${ansDispLetter}</span>`
        : `<span>答錯了，正確答案是 <strong>${ansDispLetter}</strong>（原題答案 ${q.ans}）</span>`;
      fb.classList.remove("hidden");
    } else if (!isExam && showAns) {
      const ansDispIdx = order.indexOf(LETTERS.indexOf(q.ans));
      const ansDispLetter = LETTERS[ansDispIdx];
      fb.className = "feedback-banner study";
      fb.innerHTML = `<span>正確答案：<strong>${ansDispLetter}</strong>（${escapeHtml(q.options[LETTERS.indexOf(q.ans)])}）</span>`;
      fb.classList.remove("hidden");
    } else {
      fb.classList.add("hidden");
    }

    // Wrong bank remove button
    const inWrong = state.wrongIds.includes(q.id);
    $("btnRemoveWrong").classList.toggle("hidden", isExam || !inWrong);

    $("btnPrev").disabled = session.index === 0;
    const isLast = session.index === total - 1;
    $("btnNext").textContent = isLast ? (isExam ? "交卷" : "完成練習") : "下一題 →";

    if (!$("mapDrawer").classList.contains("hidden")) renderMapGrid();
  }

  function handleSelect(origLetter) {
    if (!session) return;
    const id = session.ids[session.index];
    const q = byId.get(id);
    if (session.mode === "exam") {
      session.answers[id] = origLetter;
      renderQuestion();
      return;
    }
    if (session.answers[id] !== undefined) return; // already answered in practice

    session.answers[id] = origLetter;
    const ok = origLetter === q.ans;
    recordAttempt(id, origLetter, ok);
    updateHeaderStats();
    renderQuestion();

    if (ok && state.opts.autoNext && session.index < session.ids.length - 1) {
      clearTimeout(autoNextTimeout);
      autoNextTimeout = setTimeout(() => {
        if (session && session.ids[session.index] === id) {
          goNext();
        }
      }, 550);
    }
  }

  function recordAttempt(id, origLetter, ok) {
    const h = state.history[id] || { correct: 0, wrong: 0, lastChoice: null, lastCorrect: false, ts: 0 };
    if (ok) {
      h.correct++;
      state.streak++;
      if (state.streak > state.bestStreak) state.bestStreak = state.streak;
    } else {
      h.wrong++;
      state.streak = 0;
      if (!state.wrongIds.includes(id)) state.wrongIds.push(id);
    }
    h.lastChoice = origLetter;
    h.lastCorrect = ok;
    h.ts = Date.now();
    state.history[id] = h;
    saveState();
  }

  function goPrev() {
    if (!session || session.index <= 0) return;
    clearTimeout(autoNextTimeout);
    session.index--;
    renderQuestion();
  }

  function goNext() {
    if (!session) return;
    clearTimeout(autoNextTimeout);
    if (session.index < session.ids.length - 1) {
      session.index++;
      renderQuestion();
    } else if (session.mode === "exam") {
      submitExam();
    } else {
      showToast("已完成本組全部題目！");
      switchView("dashboard");
    }
  }

  function toggleStar(id) {
    const idx = state.bookmarks.indexOf(id);
    if (idx === -1) {
      state.bookmarks.push(id);
      showToast("已加入收藏");
    } else {
      state.bookmarks.splice(idx, 1);
      showToast("已取消收藏");
    }
    saveState();
  }

  // ---- Exam Submission & Result ----
  function submitExam() {
    if (!session) return;
    const unanswered = session.ids.filter((id) => !session.answers[id]).length;
    if (unanswered > 0 && session.remainingSec > 0) {
      const ok = window.confirm(`還有 ${unanswered} 題尚未作答，確定要交卷嗎？`);
      if (!ok) return;
    }
    stopTimer();
    const durationSec = Math.round((Date.now() - session.startedAt) / 1000);
    let correct = 0;
    let wrong = 0;
    const details = [];
    for (const id of session.ids) {
      const q = byId.get(id);
      const chosen = session.answers[id] || null;
      const isOk = chosen === q.ans;
      if (chosen === null) {
        details.push({ id, q, chosen: null, status: "unanswered" });
      } else {
        recordAttempt(id, chosen, isOk);
        if (isOk) {
          correct++;
          details.push({ id, q, chosen, status: "correct" });
        } else {
          wrong++;
          details.push({ id, q, chosen, status: "wrong" });
        }
      }
    }

    lastExamResult = {
      total: session.ids.length,
      correct,
      wrong,
      unanswered,
      durationSec,
      details,
    };
    session = null;
    resultFilter = "all";
    renderResult();
    switchView("result");
  }

  function renderResult() {
    if (!lastExamResult) return;
    const r = lastExamResult;
    const pct = r.total ? Math.round((r.correct / r.total) * 100) : 0;
    const rawScore = (r.correct * 0.5).toFixed(1).replace(/\.0$/, "");
    const rawMax = (r.total * 0.5).toFixed(1).replace(/\.0$/, "");

    $("scoreRing").style.setProperty("--pct", `${pct}%`);
    $("resPct").textContent = `${pct}%`;
    $("resHeadline").textContent = pct >= 90 ? "太厲害了，穩過水準！" : pct >= 70 ? "不錯喔，再把錯題補齊！" : "加油，多練幾次錯題就能大幅進步！";
    $("resRawScore").textContent = `${rawScore} / ${rawMax}`;
    $("resCorrect").textContent = r.correct;
    $("resWrong").textContent = r.wrong;
    $("resUnanswered").textContent = r.unanswered;
    $("resDuration").textContent = formatTime(r.durationSec);

    $("btnRetryExamWrong").disabled = r.wrong + r.unanswered === 0;

    document.querySelectorAll("#resFilterTabs .pill-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.filter === resultFilter);
    });

    const filtered = r.details.filter((d) => resultFilter === "all" || d.status === resultFilter);
    const listEl = $("reviewList");
    if (!filtered.length) {
      listEl.innerHTML = `<div class="muted" style="padding:12px 0;">此分類沒有題目。</div>`;
      return;
    }
    listEl.innerHTML = filtered.map((d) => {
      const tag = d.status === "correct"
        ? `<span class="badge badge-ok">答對</span>`
        : d.status === "wrong"
          ? `<span class="badge badge-err">答錯（選 ${d.chosen} / 答 ${d.q.ans}）</span>`
          : `<span class="badge badge-muted">未作答（答 ${d.q.ans}）</span>`;
      const opts = d.q.options.map((text, idx) => {
        const letter = LETTERS[idx];
        let cls = "mini-opt";
        if (letter === d.q.ans) cls += " is-ans";
        else if (letter === d.chosen && d.status === "wrong") cls += " is-wrong";
        return `<div class="${cls}"><strong>${letter}.</strong> ${escapeHtml(text)}</div>`;
      }).join("");
      return `
        <div class="review-item">
          <div class="review-head">
            <div class="tag-row">
              <span class="badge badge-id">#${d.id}</span>
              <span class="badge badge-cat">${escapeHtml(d.q.category)}</span>
              ${tag}
            </div>
          </div>
          <div class="review-q">${escapeHtml(d.q.q)}</div>
          <div class="mini-options">${opts}</div>
        </div>
      `;
    }).join("");
  }

  // ---- Question Map Drawer ----
  function openDrawer() {
    if (!session) return;
    $("drawerBackdrop").classList.remove("hidden");
    $("mapDrawer").classList.remove("hidden");
    renderMapGrid();
  }
  function closeDrawer() {
    $("drawerBackdrop").classList.add("hidden");
    $("mapDrawer").classList.add("hidden");
  }
  function renderMapGrid() {
    if (!session) return;
    $("mapSubtitle").textContent = `共 ${session.ids.length} 題`;
    const grid = $("mapGrid");
    grid.innerHTML = session.ids.map((id, idx) => {
      const q = byId.get(id);
      const chosen = session.answers[id];
      let cls = "map-cell";
      if (idx === session.index) cls += " current";
      else if (chosen) {
        if (session.mode === "exam") cls += " selected";
        else cls += chosen === q.ans ? " correct" : " wrong";
      }
      if (state.bookmarks.includes(id)) cls += " starred";
      return `<button class="${cls}" data-idx="${idx}" type="button" title="#${id}">${idx + 1}</button>`;
    }).join("");

    grid.querySelectorAll(".map-cell").forEach((btn) => {
      btn.addEventListener("click", () => {
        session.index = Number(btn.dataset.idx);
        renderQuestion();
        closeDrawer();
      });
    });
  }

  // ---- Question Bank Search View ----
  function renderBank() {
    const kw = $("bankSearch").value.trim().toLowerCase();
    const src = $("bankSource").value;
    const cat = $("bankCategory").value;
    const showAns = $("bankShowAns").checked;
    const dedup = $("bankDedup").checked;

    const basePool = QUESTIONS.filter((q) => {
      if (src !== "ALL" && q.source !== src) return false;
      if (cat !== "ALL" && q.category !== cat) return false;
      return true;
    });
    const scopedDupInfo = buildDuplicateInfo(basePool);

    const list = basePool.filter((q) => {
      if (dedup && scopedDupInfo.dupIds.has(q.id)) return false;

      const h = state.history[q.id];
      if (bankStatusFilter === "unanswered" && h) return false;
      if (bankStatusFilter === "correct" && (!h || !h.lastCorrect)) return false;
      if (bankStatusFilter === "wrong" && !state.wrongIds.includes(q.id)) return false;
      if (bankStatusFilter === "origWrong" && !q.origWrong) return false;
      if (bankStatusFilter === "bookmarked" && !state.bookmarks.includes(q.id)) return false;
      if (bankStatusFilter === "dup") {
        const g = dupGroups.get(questionSignature(q)) || [];
        if (g.length <= 1) return false;
      }

      if (kw) {
        const cleanKw = kw.replace(/^#/, "");
        if (String(q.id) === cleanKw) return true;
        const hay = `${q.id} ${sourceLabel(q)} ${sourceShortName(q.source)} ${q.category} ${q.q} ${q.options.join(" ")}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    $("bankCount").textContent = `顯示 ${list.length} / ${QUESTIONS.length} 題`;
    const listEl = $("bankList");
    if (!list.length) {
      listEl.innerHTML = `<div class="panel muted" style="text-align:center;">找不到符合條件的題目。</div>`;
      return;
    }

    listEl.innerHTML = list.map((q) => {
      const h = state.history[q.id];
      const starred = state.bookmarks.includes(q.id);
      const group = dupGroups.get(questionSignature(q)) || [];
      const dupBadge = group.length > 1
        ? `<span class="badge badge-muted">重複 ${group.filter((x) => x !== q.id).map((x) => `#${x}`).join(",")}</span>`
        : "";
      const histBadge = !h
        ? ""
        : h.lastCorrect
          ? `<span class="badge badge-ok">答對</span>`
          : `<span class="badge badge-err">答錯</span>`;

      const opts = q.options.map((text, idx) => {
        const letter = LETTERS[idx];
        const cls = showAns && letter === q.ans ? "mini-opt is-ans" : "mini-opt";
        return `<div class="${cls}"><strong>${letter}.</strong> ${escapeHtml(text)}</div>`;
      }).join("");

      return `
        <div class="bank-item">
          <div class="bank-item-head">
            <div class="tag-row">
              <span class="badge badge-id">#${q.id}</span>
              <span class="badge badge-cat">${escapeHtml(sourceLabel(q))}</span>
              <span class="badge badge-cat">${escapeHtml(q.category)}</span>
              ${histBadge}
              ${dupBadge}
            </div>
            <div class="bank-item-actions">
              <button class="icon-pill star-btn ${starred ? "active" : ""}" data-star="${q.id}" type="button">${starred ? "★" : "☆"}</button>
              <button class="btn btn-secondary btn-sm" data-jump="${q.id}" type="button">刷這題</button>
            </div>
          </div>
          <div class="bank-q">${escapeHtml(q.q)}</div>
          ${q.note ? `<div class="q-note">${escapeHtml(q.note)}</div>` : ""}
          <div class="mini-options">${opts}</div>
        </div>
      `;
    }).join("");

    listEl.querySelectorAll("[data-star]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleStar(Number(btn.dataset.star));
        renderBank();
      });
    });
    listEl.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = Number(btn.dataset.jump);
        const ids = list.map((x) => x.id);
        const idx = ids.indexOf(targetId);
        startSession(showAns ? "study" : "sequential", ids, Math.max(0, idx));
      });
    });
  }

  // ---- Export / Import / Reset ----
  function exportProgress() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `erp-quiz-progress-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已匯出進度檔");
  }

  function importProgress(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== "object") throw new Error("invalid");
        state = {
          ...defaultState(),
          ...parsed,
          opts: { ...defaultState().opts, ...(parsed.opts || {}) },
        };
        saveState();
        initSelects();
        renderDashboard();
        showToast("已匯入進度！");
      } catch {
        showToast("匯入失敗：檔案格式不正確");
      }
    };
    reader.readAsText(file);
  }

  // ---- Wire Events ----
  function bindEvents() {
    $("btnTheme").addEventListener("click", toggleTheme);
    $("btnHomeLogo").addEventListener("click", () => switchView("dashboard"));
    document.querySelectorAll(".nav-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchView(tab.dataset.view));
    });

    $("btnResume").addEventListener("click", () => startSession("sequential"));
    $("btnQuickRandom").addEventListener("click", () => startSession("random"));
    $("btnLoadOrigWrong").addEventListener("click", () => {
      const origIds = QUESTIONS.filter((q) => q.origWrong).map((q) => q.id);
      let added = 0;
      for (const id of origIds) {
        if (!state.wrongIds.includes(id)) {
          state.wrongIds.push(id);
          added++;
        }
      }
      saveState();
      renderDashboard();
      showToast(added ? `已匯入 ${added} 題原卷參考錯題至個人錯題本` : "原卷 5 題錯題已在你的錯題本中");
    });

    $("filterSource").addEventListener("change", (e) => {
      state.opts.source = e.target.value;
      $("bankSource").value = e.target.value;
      state.lastSeqIndex = 0;
      saveState();
      renderDashboard();
    });
    $("filterCategory").addEventListener("change", (e) => {
      state.opts.category = e.target.value;
      state.lastSeqIndex = 0;
      saveState();
      renderDashboard();
    });
    $("optDedup").addEventListener("change", (e) => {
      state.opts.dedup = e.target.checked;
      $("bankDedup").checked = e.target.checked;
      state.lastSeqIndex = 0;
      saveState();
      renderDashboard();
    });
    $("optShuffleOptions").addEventListener("change", (e) => {
      state.opts.shuffleOptions = e.target.checked;
      saveState();
    });
    $("optAutoNext").addEventListener("change", (e) => {
      state.opts.autoNext = e.target.checked;
      saveState();
    });

    document.querySelectorAll(".mode-card[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => startSession(btn.dataset.mode));
    });

    $("btnStartExam").addEventListener("click", () => {
      const count = Number($("examCount").value);
      const minutes = Number($("examMinutes").value);
      startSession("exam", null, 0, { count, minutes });
    });

    $("btnExport").addEventListener("click", exportProgress);
    $("inputImport").addEventListener("change", (e) => {
      importProgress(e.target.files[0]);
      e.target.value = "";
    });
    $("btnReset").addEventListener("click", () => {
      if (!window.confirm("確定要清空所有作答紀錄、個人錯題與收藏嗎？")) return;
      state = defaultState();
      saveState();
      initSelects();
      renderDashboard();
      showToast("已重置紀錄");
    });

    // Quiz view
    $("btnExitQuiz").addEventListener("click", () => {
      if (session?.mode === "exam") {
        if (!window.confirm("模擬測驗進行中，離開將不會計分，確定要離開嗎？")) return;
      }
      session = null;
      switchView("dashboard");
    });
    $("btnPrev").addEventListener("click", goPrev);
    $("btnNext").addEventListener("click", goNext);
    $("btnSubmitExam").addEventListener("click", submitExam);
    $("btnOpenMap").addEventListener("click", openDrawer);
    $("btnToggleMapInline").addEventListener("click", openDrawer);
    $("btnCloseMap").addEventListener("click", closeDrawer);
    $("drawerBackdrop").addEventListener("click", closeDrawer);

    $("btnStar").addEventListener("click", () => {
      if (!session) return;
      toggleStar(session.ids[session.index]);
      renderQuestion();
    });

    $("btnToggleAnswer").addEventListener("click", () => {
      if (!session || session.mode === "exam") return;
      const id = session.ids[session.index];
      session.revealed[id] = !session.revealed[id];
      renderQuestion();
    });

    $("btnRemoveWrong").addEventListener("click", () => {
      if (!session) return;
      const id = session.ids[session.index];
      state.wrongIds = state.wrongIds.filter((x) => x !== id);
      saveState();
      showToast("已移出錯題本");
      renderQuestion();
    });

    // Result view
    $("btnRetryExamWrong").addEventListener("click", () => {
      if (!lastExamResult) return;
      const ids = lastExamResult.details.filter((d) => d.status !== "correct").map((d) => d.id);
      startSession("wrong", ids, 0);
    });
    $("btnNewExam").addEventListener("click", () => {
      const count = Number($("examCount").value);
      const minutes = Number($("examMinutes").value);
      startSession("exam", null, 0, { count, minutes });
    });
    $("btnResultHome").addEventListener("click", () => switchView("dashboard"));
    document.querySelectorAll("#resFilterTabs .pill-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        resultFilter = tab.dataset.filter;
        renderResult();
      });
    });

    // Bank view
    $("bankSearch").addEventListener("input", renderBank);
    $("bankSource").addEventListener("change", renderBank);
    $("bankCategory").addEventListener("change", renderBank);
    $("bankShowAns").addEventListener("change", renderBank);
    $("bankDedup").addEventListener("change", renderBank);
    document.querySelectorAll("#bankStatusTabs .pill-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll("#bankStatusTabs .pill-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        bankStatusFilter = tab.dataset.status;
        renderBank();
      });
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (!$("viewQuiz").classList.contains("active") || !session) return;
      const tag = e.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

      const k = e.key.toUpperCase();
      if (["A", "B", "C", "D"].includes(k)) {
        const dispIdx = LETTERS.indexOf(k);
        const order = session.optOrder[session.ids[session.index]] || [0, 1, 2, 3];
        handleSelect(LETTERS[order[dispIdx]]);
      } else if (["1", "2", "3", "4"].includes(e.key)) {
        const dispIdx = Number(e.key) - 1;
        const order = session.optOrder[session.ids[session.index]] || [0, 1, 2, 3];
        handleSelect(LETTERS[order[dispIdx]]);
      } else if (e.key === "ArrowLeft") {
        goPrev();
      } else if (e.key === "ArrowRight" || e.key === "Enter") {
        goNext();
      } else if (k === "S") {
        toggleStar(session.ids[session.index]);
        renderQuestion();
      } else if (k === "R" && session.mode !== "exam" && session.mode !== "study") {
        const id = session.ids[session.index];
        session.revealed[id] = !session.revealed[id];
        renderQuestion();
      } else if (k === "G") {
        if ($("mapDrawer").classList.contains("hidden")) openDrawer();
        else closeDrawer();
      } else if (e.key === "Escape") {
        closeDrawer();
      }
    });
  }

  // ---- Init ----
  initTheme();
  initSelects();
  bindEvents();
  renderDashboard();
})();
