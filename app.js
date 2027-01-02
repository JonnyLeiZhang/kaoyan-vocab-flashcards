(() => {
  const STORAGE_KEY = "kaoyan_flashcards_state_v1";
  const CFG_STORAGE_KEY = "kaoyan_supabase_cfg_v1";

  // Cloud sync state
  let sbClient = null;
  let currentUser = null;
  let pushTimer = null;
  let isSyncing = false;
  let lastSyncTime = null;

  // State persisted in localStorage
  const defaultState = () => ({
    mastered: {},     // { wordLower: timestamp }
    reinforce: {},    // { wordLower: timestamp }
    customWords: [],  // [{ w, p, t: [{pos, cn}], s, sc }]
    todayDate: getTodayStr(),
    todayCount: 0,
    theme: "light",
    autoSpeak: true,
    activeDeck: "kaoyan",
    nickname: "",
  });

  function getTodayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  let state = loadState();
  let mode = "unmastered"; // "unmastered" | "reinforce" | "mastered"
  let currentWord = null;
  let isFlipped = false;
  let recentQueue = []; // Avoid repeating the last 25 words
  let undoStack = [];   // [{ word, prevMastered, prevReinforce }]

  // Build combined vocabulary map for active deck + global lookup across all decks
  let allVocab = [];
  let vocabByKey = new Map();
  let globalVocabByKey = new Map();

  function getDeckBase(deckId) {
    if (deckId === "daily") {
      return Array.isArray(window.DAILY_VOCAB) ? window.DAILY_VOCAB : [];
    }
    return Array.isArray(window.KAOYAN_VOCAB) ? window.KAOYAN_VOCAB : [];
  }

  function rebuildVocab() {
    globalVocabByKey = new Map();
    for (const src of [window.KAOYAN_VOCAB, window.DAILY_VOCAB]) {
      if (!Array.isArray(src)) continue;
      for (const item of src) {
        const key = item.w.toLowerCase();
        if (!globalVocabByKey.has(key)) globalVocabByKey.set(key, item);
      }
    }

    const base = getDeckBase(state.activeDeck || "kaoyan");
    vocabByKey = new Map();
    allVocab = [];
    for (const item of base) {
      const key = item.w.toLowerCase();
      if (!vocabByKey.has(key)) {
        vocabByKey.set(key, item);
        allVocab.push(item);
      }
    }
    for (const item of state.customWords || []) {
      const key = item.w.toLowerCase();
      vocabByKey.set(key, item);
      globalVocabByKey.set(key, item);
      if (!allVocab.some((x) => x.w.toLowerCase() === key)) {
        allVocab.push(item);
      }
    }
    document.getElementById("totalBadge").textContent = `${allVocab.length} 词`;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const merged = { ...defaultState(), ...parsed };
      const today = getTodayStr();
      if (merged.todayDate !== today) {
        merged.todayDate = today;
        merged.todayCount = 0;
      }
      return merged;
    } catch {
      return defaultState();
    }
  }

  function saveState(skipCloud = false) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn("Failed to save state:", e);
    }
    if (!skipCloud && currentUser && sbClient) {
      scheduleCloudPush();
    }
  }

  // DOM refs
  const flashcard = document.getElementById("flashcard");
  const emptyState = document.getElementById("emptyState");
  const emptyTitle = document.getElementById("emptyTitle");
  const emptyDesc = document.getElementById("emptyDesc");
  const actionBar = document.getElementById("actionBar");
  const statusPill = document.getElementById("statusPill");
  const wordText = document.getElementById("wordText");
  const wordPhonetic = document.getElementById("wordPhonetic");
  const frontPrompt = document.getElementById("frontPrompt");
  const backContent = document.getElementById("backContent");
  const translationsList = document.getElementById("translationsList");
  const sentenceEn = document.getElementById("sentenceEn");
  const sentenceCn = document.getElementById("sentenceCn");

  const countUnmastered = document.getElementById("countUnmastered");
  const countReinforce = document.getElementById("countReinforce");
  const countMastered = document.getElementById("countMastered");
  const todayCountEl = document.getElementById("todayCount");

  const btnUndo = document.getElementById("btnUndo");
  const btnReinforce = document.getElementById("btnReinforce");
  const btnNext = document.getElementById("btnNext");
  const btnMaster = document.getElementById("btnMaster");
  const btnSpeakWord = document.getElementById("btnSpeakWord");
  const btnSpeakSentence = document.getElementById("btnSpeakSentence");
  const btnAutoSpeak = document.getElementById("btnAutoSpeak");
  const autoSpeakText = document.getElementById("autoSpeakText");
  const deckSelect = document.getElementById("deckSelect");

  function applyAutoSpeakUI() {
    const on = state.autoSpeak !== false;
    btnAutoSpeak.classList.toggle("active-toggle", on);
    autoSpeakText.textContent = on ? "自动发音" : "已静音";
  }

  const toastEl = document.getElementById("toast");
  let toastTimer = null;

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 2000);
  }

  // Theme
  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    document.getElementById("iconSun").classList.toggle("hidden", t === "dark");
    document.getElementById("iconMoon").classList.toggle("hidden", t !== "dark");
  }

  // Pool helpers
  function getPool(targetMode = mode) {
    if (targetMode === "reinforce") {
      return allVocab.filter((x) => {
        const k = x.w.toLowerCase();
        return state.reinforce[k] && !state.mastered[k];
      });
    }
    if (targetMode === "mastered") {
      return allVocab.filter((x) => Boolean(state.mastered[x.w.toLowerCase()]));
    }
    // unmastered
    return allVocab.filter((x) => !state.mastered[x.w.toLowerCase()]);
  }

  function updateCounts() {
    let unm = 0;
    let rei = 0;
    let mas = 0;
    for (const item of allVocab) {
      const k = item.w.toLowerCase();
      if (state.mastered[k]) {
        mas++;
      } else {
        unm++;
        if (state.reinforce[k]) rei++;
      }
    }
    countUnmastered.textContent = unm;
    countReinforce.textContent = rei;
    countMastered.textContent = mas;
    todayCountEl.textContent = state.todayCount || 0;
    btnUndo.disabled = undoStack.length === 0;
  }

  function pickRandomWord() {
    const pool = getPool();
    if (pool.length === 0) return null;

    // Exclude recently seen words if pool is large enough
    const recentSet = new Set(recentQueue);
    let candidates = pool.filter((x) => !recentSet.has(x.w.toLowerCase()));
    if (candidates.length === 0) {
      recentQueue = [];
      candidates = pool;
    }

    // In "unmastered" mode, give words marked as "reinforce" a higher chance (~35%)
    if (mode === "unmastered") {
      const reinforceCandidates = candidates.filter((x) => state.reinforce[x.w.toLowerCase()]);
      if (reinforceCandidates.length > 0 && Math.random() < 0.35) {
        return reinforceCandidates[Math.floor(Math.random() * reinforceCandidates.length)];
      }
    }

    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function highlightWordInSentence(sentence, word) {
    const safeSent = escapeHtml(sentence || "");
    const cleanWord = (word || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!cleanWord) return safeSent;
    // Match the word and common inflections (s, es, ed, ing, d, er, est)
    const regex = new RegExp(`\\b(${cleanWord}(?:s|es|ed|d|ing|er|est|ly)?)\\b`, "gi");
    return safeSent.replace(regex, "<mark>$1</mark>");
  }

  function renderCard(wordObj) {
    currentWord = wordObj;
    isFlipped = false;

    if (!wordObj) {
      flashcard.classList.add("hidden");
      actionBar.classList.add("hidden");
      emptyState.classList.remove("hidden");
      if (mode === "reinforce") {
        emptyTitle.textContent = "还没有「强化生词」";
        emptyDesc.textContent = "在随机刷词中点击「🔥 需要强化」，或在右上角「词库」中批量导入你的生词。";
      } else if (mode === "mastered") {
        emptyTitle.textContent = "还没有「已掌握」的词";
        emptyDesc.textContent = "刷到认识的词时点「✅ 已掌握」，就能把它移出随机推送池。";
      } else {
        emptyTitle.textContent = "太厉害了，词库全部掌握！";
        emptyDesc.textContent = "你可以去「已掌握」复习，或导入新的生词。";
      }
      return;
    }

    flashcard.classList.remove("hidden", "flipped");
    actionBar.classList.remove("hidden");
    emptyState.classList.add("hidden");
    frontPrompt.classList.remove("hidden");
    backContent.classList.add("hidden");

    const key = wordObj.w.toLowerCase();
    statusPill.classList.remove("hidden", "mastered");
    if (state.mastered[key]) {
      statusPill.textContent = "✅ 已掌握";
      statusPill.classList.add("mastered");
    } else if (state.reinforce[key]) {
      statusPill.textContent = "🔥 强化生词";
    } else {
      statusPill.classList.add("hidden");
    }

    wordText.textContent = wordObj.w;
    wordPhonetic.textContent = wordObj.p ? `/${wordObj.p}/` : "";

    // Build translations (hidden until flipped)
    translationsList.innerHTML = "";
    const transArr = wordObj.t && wordObj.t.length ? wordObj.t : [{ pos: "", cn: "暂无释义" }];
    for (const item of transArr) {
      const row = document.createElement("div");
      row.className = "trans-item";
      if (item.pos) {
        const tag = document.createElement("span");
        tag.className = "pos-tag";
        tag.textContent = item.pos.endsWith(".") ? item.pos : `${item.pos}.`;
        row.appendChild(tag);
      }
      const cn = document.createElement("span");
      cn.className = "trans-cn";
      cn.textContent = item.cn;
      row.appendChild(cn);
      translationsList.appendChild(row);
    }

    // Build daily sentence
    sentenceEn.innerHTML = highlightWordInSentence(wordObj.s, wordObj.w);
    sentenceCn.textContent = wordObj.sc || "";

    // Update master button label when in mastered mode
    btnMaster.querySelector(".btn-main").textContent = state.mastered[key] ? "↩ 移出已掌握" : "✅ 已掌握";

    // Auto-pronounce the word when it appears
    if (state.autoSpeak !== false && wordObj.w) {
      speakText(wordObj.w, true);
    }
  }

  function flipCard() {
    if (!currentWord || isFlipped) return;
    isFlipped = true;
    flashcard.classList.add("flipped");
    frontPrompt.classList.add("hidden");
    backContent.classList.remove("hidden");
  }

  function goNext() {
    if (currentWord) {
      recentQueue.push(currentWord.w.toLowerCase());
      if (recentQueue.length > 25) recentQueue.shift();
    }
    const next = pickRandomWord();
    renderCard(next);
    updateCounts();
  }

  function bumpTodayCount() {
    const today = getTodayStr();
    if (state.todayDate !== today) {
      state.todayDate = today;
      state.todayCount = 0;
    }
    state.todayCount += 1;
  }

  function markReinforce() {
    if (!currentWord) return;
    const key = currentWord.w.toLowerCase();
    undoStack.push({
      word: currentWord,
      prevMastered: state.mastered[key],
      prevReinforce: state.reinforce[key],
    });
    if (undoStack.length > 30) undoStack.shift();

    delete state.mastered[key];
    state.reinforce[key] = Date.now();
    bumpTodayCount();
    saveState();
    showToast(`已加入强化：${currentWord.w}`);
    goNext();
  }

  function markMaster() {
    if (!currentWord) return;
    const key = currentWord.w.toLowerCase();
    undoStack.push({
      word: currentWord,
      prevMastered: state.mastered[key],
      prevReinforce: state.reinforce[key],
    });
    if (undoStack.length > 30) undoStack.shift();

    if (state.mastered[key]) {
      delete state.mastered[key];
      showToast(`已移回未掌握：${currentWord.w}`);
    } else {
      state.mastered[key] = Date.now();
      delete state.reinforce[key];
      showToast(`已斩掉：${currentWord.w}`);
    }
    bumpTodayCount();
    saveState();
    goNext();
  }

  function undoLast() {
    if (undoStack.length === 0) return;
    const last = undoStack.pop();
    const key = last.word.w.toLowerCase();
    if (last.prevMastered) state.mastered[key] = last.prevMastered;
    else delete state.mastered[key];

    if (last.prevReinforce) state.reinforce[key] = last.prevReinforce;
    else delete state.reinforce[key];

    saveState();
    updateCounts();
    renderCard(last.word);
    showToast(`已撤销：${last.word.w}`);
  }

  // Speech synthesis (offline browser TTS)
  function speakText(text, silentOnError = false) {
    if (!text || !("speechSynthesis" in window)) {
      if (!silentOnError) showToast("当前浏览器不支持语音朗读");
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "en-US";
      utter.rate = 0.95;
      window.speechSynthesis.speak(utter);
    } catch {
      if (!silentOnError) showToast("语音朗读失败");
    }
  }

  // Event Listeners: Card & Actions
  flashcard.addEventListener("click", (e) => {
    if (e.target.closest(".audio-btn")) return;
    if (!isFlipped) flipCard();
  });

  btnSpeakWord.addEventListener("click", (e) => {
    e.stopPropagation();
    if (currentWord) speakText(currentWord.w);
  });

  btnSpeakSentence.addEventListener("click", (e) => {
    e.stopPropagation();
    if (currentWord && currentWord.s) speakText(currentWord.s);
  });

  btnReinforce.addEventListener("click", markReinforce);
  btnMaster.addEventListener("click", markMaster);
  btnNext.addEventListener("click", () => {
    bumpTodayCount();
    saveState();
    goNext();
  });
  btnUndo.addEventListener("click", undoLast);

  // Mode Tabs
  document.querySelectorAll(".mode-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".mode-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      mode = tab.dataset.mode;
      recentQueue = [];
      renderCard(pickRandomWord());
      updateCounts();
    });
  });

  document.getElementById("btnSwitchAll").addEventListener("click", () => {
    document.querySelector('.mode-tab[data-mode="unmastered"]').click();
  });

  // Theme Toggle
  document.getElementById("btnTheme").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme(state.theme);
    saveState();
  });

  // Auto-Speak Toggle
  btnAutoSpeak.addEventListener("click", () => {
    state.autoSpeak = state.autoSpeak === false ? true : false;
    applyAutoSpeakUI();
    saveState(true);
    if (state.autoSpeak && currentWord) {
      speakText(currentWord.w);
    } else if (!state.autoSpeak && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    showToast(state.autoSpeak ? "🔊 已开启出词自动发音" : "🔇 已关闭自动发音");
  });

  // Keyboard Shortcuts
  document.addEventListener("keydown", (e) => {
    const modalOpen = !document.getElementById("modalBackdrop").classList.contains("hidden");
    const authOpen = !document.getElementById("authModalBackdrop").classList.contains("hidden");
    const lbOpen = !document.getElementById("leaderboardModalBackdrop").classList.contains("hidden");
    if (modalOpen) {
      if (e.key === "Escape") closeModal();
      return;
    }
    if (authOpen) {
      if (e.key === "Escape") closeAuthModal();
      return;
    }
    if (lbOpen) {
      if (e.key === "Escape") closeLeaderboardModal();
      return;
    }
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;

    if (e.code === "Space") {
      e.preventDefault();
      if (!isFlipped) flipCard();
      else {
        bumpTodayCount();
        saveState();
        goNext();
      }
    } else if (e.key === "1") {
      markReinforce();
    } else if (e.key === "2") {
      markMaster();
    } else if (e.key === "ArrowRight" || e.key === "Enter") {
      bumpTodayCount();
      saveState();
      goNext();
    } else if (e.key.toLowerCase() === "z") {
      undoLast();
    } else if (e.key.toLowerCase() === "r") {
      if (currentWord) speakText(currentWord.w);
    } else if (e.key.toLowerCase() === "s") {
      if (currentWord && currentWord.s) speakText(currentWord.s);
    }
  });

  // Modal Logic
  const modalBackdrop = document.getElementById("modalBackdrop");

  function switchModalTab(panelName) {
    document.querySelectorAll(".modal-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.panel === panelName);
    });
    document.querySelectorAll(".modal-panel").forEach((p) => {
      p.classList.toggle("hidden", p.id !== `panel-${panelName}`);
    });
    if (panelName === "reinforce-list") renderWordStatusList("reinforce");
    if (panelName === "mastered-list") renderWordStatusList("mastered");
  }

  function openModal(initialPanel = null) {
    modalBackdrop.classList.remove("hidden");
    if (initialPanel) {
      switchModalTab(initialPanel);
    } else {
      const activeTab = document.querySelector(".modal-tab.active");
      const panelName = activeTab ? activeTab.dataset.panel : "reinforce-list";
      if (panelName === "reinforce-list") renderWordStatusList("reinforce");
      if (panelName === "mastered-list") renderWordStatusList("mastered");
    }
  }

  function closeModal() {
    modalBackdrop.classList.add("hidden");
    updateCounts();
    if (!currentWord) renderCard(pickRandomWord());
  }

  document.getElementById("btnManage").addEventListener("click", () => openModal());
  document.getElementById("btnQuickList").addEventListener("click", () => {
    openModal(mode === "mastered" ? "mastered-list" : "reinforce-list");
  });
  document.getElementById("btnCloseModal").addEventListener("click", closeModal);
  modalBackdrop.addEventListener("click", (e) => {
    if (e.target === modalBackdrop) closeModal();
  });

  document.querySelectorAll(".modal-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      switchModalTab(tab.dataset.panel);
    });
  });

  // Reinforce & Mastered Word Lists with Search + Remove
  const reinforceListSearch = document.getElementById("reinforceListSearch");
  const reinforceListMeta = document.getElementById("reinforceListMeta");
  const reinforceListContainer = document.getElementById("reinforceListContainer");
  const masteredListSearch = document.getElementById("masteredListSearch");
  const masteredListMeta = document.getElementById("masteredListMeta");
  const masteredListContainer = document.getElementById("masteredListContainer");

  function refreshCurrentCardStatusOnly() {
    if (!currentWord) return;
    const key = currentWord.w.toLowerCase();
    statusPill.classList.remove("hidden", "mastered");
    if (state.mastered[key]) {
      statusPill.textContent = "✅ 已掌握";
      statusPill.classList.add("mastered");
    } else if (state.reinforce[key]) {
      statusPill.textContent = "🔥 强化生词";
    } else {
      statusPill.classList.add("hidden");
    }
    btnMaster.querySelector(".btn-main").textContent = state.mastered[key] ? "↩ 移出已掌握" : "✅ 已掌握";
  }

  function renderWordStatusList(listType) {
    const isReinforce = listType === "reinforce";
    const searchEl = isReinforce ? reinforceListSearch : masteredListSearch;
    const metaEl = isReinforce ? reinforceListMeta : masteredListMeta;
    const containerEl = isReinforce ? reinforceListContainer : masteredListContainer;

    const query = (searchEl.value || "").trim().toLowerCase();
    const mapObj = isReinforce ? state.reinforce || {} : state.mastered || {};
    const keys = Object.keys(mapObj).filter((k) => (isReinforce ? !state.mastered?.[k] : true));
    // Sort most recently marked first
    keys.sort((a, b) => (mapObj[b] || 0) - (mapObj[a] || 0));

    const matched = [];
    for (const k of keys) {
      const item = globalVocabByKey.get(k) || { w: k, p: "", t: [{ pos: "", cn: "" }] };
      const cnText = (item.t || []).map((x) => (x.pos ? `${x.pos}. ${x.cn}` : x.cn)).join("；");
      if (!query || item.w.toLowerCase().includes(query) || cnText.toLowerCase().includes(query)) {
        matched.push({ key: k, item, cnText });
      }
    }

    const label = isReinforce ? "需加强" : "已掌握";
    metaEl.textContent = query
      ? `找到 ${matched.length} / ${keys.length} 个${label}单词`
      : `共 ${keys.length} 个${label}单词`;

    if (keys.length === 0) {
      containerEl.innerHTML = `<p class="muted-tip">还没有${label}的单词。</p>`;
      return;
    }
    if (matched.length === 0) {
      containerEl.innerHTML = `<p class="muted-tip">没有找到包含 “${escapeHtml(searchEl.value)}” 的${label}单词。</p>`;
      return;
    }

    containerEl.innerHTML = "";
    const renderLimit = 100;
    const slice = matched.slice(0, renderLimit);
    for (const { key, item, cnText } of slice) {
      const row = document.createElement("div");
      row.className = "search-row";
      row.innerHTML = `
        <div style="min-width:0;flex:1;">
          <div class="search-word-line">
            <span class="search-word">${escapeHtml(item.w)}</span>
            ${item.p ? `<span class="search-phonetic">/${escapeHtml(item.p)}/</span>` : ""}
            <button class="word-speak-mini" type="button" title="发音">🔊</button>
          </div>
          <div class="search-trans">${escapeHtml(cnText || "暂无释义")}</div>
        </div>
        <div class="search-actions">
          <button class="mini-btn remove-btn" type="button">移除</button>
        </div>
      `;
      row.querySelector(".word-speak-mini").addEventListener("click", () => {
        speakText(item.w);
      });
      row.querySelector(".remove-btn").addEventListener("click", () => {
        if (isReinforce) {
          delete state.reinforce[key];
          showToast(`已从需加强移除：${item.w}`);
        } else {
          delete state.mastered[key];
          showToast(`已从已掌握移除：${item.w}`);
        }
        saveState();
        updateCounts();
        refreshCurrentCardStatusOnly();
        renderWordStatusList(listType);
      });
      containerEl.appendChild(row);
    }

    if (matched.length > renderLimit) {
      const tip = document.createElement("p");
      tip.className = "muted-tip";
      tip.textContent = `仅展示前 ${renderLimit} 条，输入关键词可精准搜索其余 ${matched.length - renderLimit} 个单词。`;
      containerEl.appendChild(tip);
    }
  }

  reinforceListSearch.addEventListener("input", () => renderWordStatusList("reinforce"));
  masteredListSearch.addEventListener("input", () => renderWordStatusList("mastered"));

  // Batch Import
  const importFileInput = document.getElementById("importFileInput");
  const importTextarea = document.getElementById("importTextarea");
  const importFeedback = document.getElementById("importFeedback");

  importFileInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    document.getElementById("importFileName").textContent = file.name;
    const reader = new FileReader();
    reader.onload = () => {
      importTextarea.value = reader.result;
    };
    reader.readAsText(file, "utf-8");
  });

  document.getElementById("btnRunImport").addEventListener("click", () => {
    const text = importTextarea.value.trim();
    if (!text) {
      importFeedback.textContent = "请先粘贴单词或选择文件。";
      return;
    }
    const tokens = text
      .split(/[\r\n,;\t]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    let matched = 0;
    let addedCustom = 0;
    for (const raw of tokens) {
      // Extract leading English word if line contains extra info
      const match = raw.match(/^([a-zA-Z][a-zA-Z\-'. ]*[a-zA-Z.]|[a-zA-Z])/);
      if (!match) continue;
      const w = match[1].trim();
      const k = w.toLowerCase();
      delete state.mastered[k];
      state.reinforce[k] = Date.now();
      if (globalVocabByKey.has(k)) {
        matched++;
      } else {
        const rest = raw.slice(match[0].length).trim();
        state.customWords.push({
          w,
          p: "",
          t: [{ pos: "", cn: rest || "自定义生词（可在词库中补充释义）" }],
          s: `I'm practicing the word "${w}" in my daily vocabulary review.`,
          sc: `我在日常背单词复习中正在练习 “${w}” 这个词。`,
        });
        addedCustom++;
      }
    }
    rebuildVocab();
    saveState();
    updateCounts();
    importFeedback.textContent = `导入完成！匹配内置考研词 ${matched} 个，新增自定义词 ${addedCustom} 个，均已加入「🔥 强化生词」。`;
    importTextarea.value = "";
  });

  // Add Single Word
  document.getElementById("btnAddWord").addEventListener("click", () => {
    const w = document.getElementById("addWord").value.trim();
    const p = document.getElementById("addPhonetic").value.trim();
    const trans = document.getElementById("addTrans").value.trim();
    const s = document.getElementById("addSentEn").value.trim();
    const sc = document.getElementById("addSentCn").value.trim();
    const fb = document.getElementById("addFeedback");

    if (!w || !trans) {
      fb.textContent = "请至少填写「英文单词」和「中文释义」。";
      return;
    }
    const k = w.toLowerCase();
    state.customWords = state.customWords.filter((x) => x.w.toLowerCase() !== k);
    state.customWords.push({
      w,
      p,
      t: [{ pos: "", cn: trans }],
      s: s || `I want to remember how to use "${w}" in everyday life.`,
      sc: sc || `我想记住在日常生活中怎么使用 “${w}”。`,
    });
    delete state.mastered[k];
    state.reinforce[k] = Date.now();

    rebuildVocab();
    saveState();
    updateCounts();
    fb.textContent = `已添加「${w}」并加入强化生词！`;
    document.getElementById("addWord").value = "";
    document.getElementById("addPhonetic").value = "";
    document.getElementById("addTrans").value = "";
    document.getElementById("addSentEn").value = "";
    document.getElementById("addSentCn").value = "";
  });

  // Search Wordbook
  const searchInput = document.getElementById("searchInput");
  const searchResults = document.getElementById("searchResults");

  function renderSearch(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      searchResults.innerHTML = `<p class="muted-tip">输入关键词即可搜索全部 ${allVocab.length} 词条，支持一键切换「强化 / 已掌握」。</p>`;
      return;
    }
    const hits = [];
    for (const item of allVocab) {
      const cnStr = (item.t || []).map((x) => x.cn).join(" ");
      if (item.w.toLowerCase().includes(q) || cnStr.toLowerCase().includes(q)) {
        hits.push(item);
        if (hits.length >= 40) break;
      }
    }
    if (hits.length === 0) {
      searchResults.innerHTML = `<p class="muted-tip">没有找到包含 “${escapeHtml(query)}” 的词条。</p>`;
      return;
    }
    searchResults.innerHTML = "";
    for (const item of hits) {
      const k = item.w.toLowerCase();
      const row = document.createElement("div");
      row.className = "search-row";
      const cnText = (item.t || []).map((x) => (x.pos ? `${x.pos}. ${x.cn}` : x.cn)).join("；");
      row.innerHTML = `
        <div>
          <div class="search-word">${escapeHtml(item.w)}</div>
          <div class="search-trans">${escapeHtml(cnText)}</div>
        </div>
        <div class="search-actions">
          <button class="mini-btn ${state.reinforce[k] ? "active-reinforce" : ""}" data-act="reinforce">🔥 强化</button>
          <button class="mini-btn ${state.mastered[k] ? "active-master" : ""}" data-act="master">✅ 掌握</button>
        </div>
      `;
      row.querySelector('[data-act="reinforce"]').addEventListener("click", () => {
        if (state.reinforce[k]) {
          delete state.reinforce[k];
        } else {
          state.reinforce[k] = Date.now();
          delete state.mastered[k];
        }
        saveState();
        updateCounts();
        renderSearch(searchInput.value);
      });
      row.querySelector('[data-act="master"]').addEventListener("click", () => {
        if (state.mastered[k]) {
          delete state.mastered[k];
        } else {
          state.mastered[k] = Date.now();
          delete state.reinforce[k];
        }
        saveState();
        updateCounts();
        renderSearch(searchInput.value);
      });
      searchResults.appendChild(row);
    }
  }

  searchInput.addEventListener("input", () => renderSearch(searchInput.value));

  // Backup & Export
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  document.getElementById("btnExportReinforceTxt").addEventListener("click", () => {
    const words = getPool("reinforce").map((x) => {
      const cn = (x.t || []).map((t) => `${t.pos ? t.pos + ". " : ""}${t.cn}`).join("；");
      return `${x.w}\t${cn}\t${x.s}`;
    });
    if (words.length === 0) {
      document.getElementById("backupFeedback").textContent = "目前还没有标记为「强化生词」的单词。";
      return;
    }
    downloadFile(`kaoyan-reinforce-${getTodayStr()}.txt`, words.join("\n"), "text/plain;charset=utf-8");
    document.getElementById("backupFeedback").textContent = `已导出 ${words.length} 个强化生词。`;
  });

  document.getElementById("btnExportBackup").addEventListener("click", () => {
    downloadFile(`kaoyan-backup-${getTodayStr()}.json`, JSON.stringify(state, null, 2), "application/json");
    document.getElementById("backupFeedback").textContent = "已下载进度备份文件。";
  });

  document.getElementById("restoreBackupInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        state = { ...defaultState(), ...parsed };
        rebuildVocab();
        saveState();
        updateCounts();
        applyTheme(state.theme);
        renderCard(pickRandomWord());
        document.getElementById("backupFeedback").textContent = "进度已恢复！";
      } catch {
        document.getElementById("backupFeedback").textContent = "备份文件格式无效，恢复失败。";
      }
    };
    reader.readAsText(file, "utf-8");
  });

  document.getElementById("btnResetProgress").addEventListener("click", () => {
    if (!confirm("确定要清空所有「已掌握」和「强化生词」标记吗？")) return;
    state.mastered = {};
    state.reinforce = {};
    state.todayCount = 0;
    undoStack = [];
    saveState();
    updateCounts();
    renderCard(pickRandomWord());
    document.getElementById("backupFeedback").textContent = "学习进度已重置。";
  });

  // =========================================================================
  // Cloud Sync (Supabase Auth + Postgres Auto-Sync)
  // =========================================================================
  const syncDot = document.getElementById("syncDot");
  const accountBtnText = document.getElementById("accountBtnText");
  const authModalBackdrop = document.getElementById("authModalBackdrop");
  const authViewConfig = document.getElementById("authViewConfig");
  const authViewLogin = document.getElementById("authViewLogin");
  const authViewLoggedIn = document.getElementById("authViewLoggedIn");
  const cfgUrlInput = document.getElementById("cfgUrl");
  const cfgKeyInput = document.getElementById("cfgKey");
  const cfgFeedback = document.getElementById("cfgFeedback");
  const authEmailInput = document.getElementById("authEmail");
  const authPasswordInput = document.getElementById("authPassword");
  const authFeedback = document.getElementById("authFeedback");
  const profileEmail = document.getElementById("profileEmail");
  const profileSyncStatus = document.getElementById("profileSyncStatus");
  const syncFeedback = document.getElementById("syncFeedback");

  function setFeedback(el, msg, isError = false) {
    el.textContent = msg;
    el.classList.toggle("error", isError);
  }

  function getSupabaseConfig() {
    const fileCfg = window.SUPABASE_CONFIG || {};
    if (fileCfg.url && fileCfg.anonKey) {
      return { url: fileCfg.url.trim(), anonKey: fileCfg.anonKey.trim() };
    }
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_STORAGE_KEY) || "null");
      if (saved && saved.url && saved.anonKey) {
        return { url: saved.url.trim(), anonKey: saved.anonKey.trim() };
      }
    } catch {
      // ignore
    }
    return { url: "", anonKey: "" };
  }

  function updateSyncBadge(status, label) {
    syncDot.className = "sync-dot";
    if (status === "online") syncDot.classList.add("online");
    else if (status === "syncing") syncDot.classList.add("syncing");
    else if (status === "error") syncDot.classList.add("error");
    accountBtnText.textContent = label;
  }

  function initSupabase() {
    const cfg = getSupabaseConfig();
    if (!cfg.url || !cfg.anonKey || !window.supabase) {
      sbClient = null;
      currentUser = null;
      updateSyncBadge("offline", "云同步");
      return false;
    }
    try {
      sbClient = window.supabase.createClient(cfg.url, cfg.anonKey);
      sbClient.auth.getSession().then(({ data }) => {
        if (data && data.session && data.session.user) {
          currentUser = data.session.user;
          updateSyncBadge("online", "已同步");
          syncWithCloud(true);
        } else {
          currentUser = null;
          updateSyncBadge("offline", "登录同步");
        }
      });
      sbClient.auth.onAuthStateChange((_event, session) => {
        currentUser = session ? session.user : null;
        if (currentUser) {
          updateSyncBadge("online", "已同步");
        } else {
          updateSyncBadge("offline", "登录同步");
        }
        renderAuthModalView();
      });
      return true;
    } catch (e) {
      console.warn("Supabase init failed:", e);
      sbClient = null;
      updateSyncBadge("error", "配置有误");
      return false;
    }
  }

  // Merge local and cloud states without losing progress from either device
  function mergeStates(local, remote) {
    const mergedMastered = {};
    const mergedReinforce = {};
    const allKeys = new Set([
      ...Object.keys(local.mastered || {}),
      ...Object.keys(local.reinforce || {}),
      ...Object.keys(remote.mastered || {}),
      ...Object.keys(remote.reinforce || {}),
    ]);

    for (const k of allKeys) {
      const mTime = Math.max(local.mastered?.[k] || 0, remote.mastered?.[k] || 0);
      const rTime = Math.max(local.reinforce?.[k] || 0, remote.reinforce?.[k] || 0);
      if (mTime > 0 && mTime >= rTime) {
        mergedMastered[k] = mTime;
      } else if (rTime > 0) {
        mergedReinforce[k] = rTime;
      }
    }

    // Merge custom words by lowercase key
    const customMap = new Map();
    for (const w of remote.custom_words || []) {
      if (w && w.w) customMap.set(w.w.toLowerCase(), w);
    }
    for (const w of local.customWords || []) {
      if (w && w.w) customMap.set(w.w.toLowerCase(), w);
    }

    const today = getTodayStr();
    const localToday = local.todayDate === today ? (local.todayCount || 0) : 0;
    const remoteToday = remote.today_date === today ? (remote.today_count || 0) : 0;

    return {
      ...local,
      mastered: mergedMastered,
      reinforce: mergedReinforce,
      customWords: Array.from(customMap.values()),
      todayDate: today,
      todayCount: Math.max(localToday, remoteToday),
    };
  }

  async function pushToCloud() {
    if (!sbClient || !currentUser) return;
    isSyncing = true;
    updateSyncBadge("syncing", "同步中...");
    try {
      const payload = {
        user_id: currentUser.id,
        mastered: state.mastered || {},
        reinforce: state.reinforce || {},
        custom_words: state.customWords || [],
        today_date: state.todayDate || getTodayStr(),
        today_count: state.todayCount || 0,
        updated_at: new Date().toISOString(),
      };
      const { error } = await sbClient
        .from("user_vocab_progress")
        .upsert(payload, { onConflict: "user_id" });
      if (error) throw error;
      await upsertLeaderboard(true);
      lastSyncTime = new Date();
      updateSyncBadge("online", "已同步");
      if (!authModalBackdrop.classList.contains("hidden")) {
        profileSyncStatus.textContent = `☁️ 上次同步：${lastSyncTime.toLocaleTimeString()}`;
      }
    } catch (e) {
      console.warn("Cloud push failed:", e);
      updateSyncBadge("error", "同步失败");
    } finally {
      isSyncing = false;
    }
  }

  function scheduleCloudPush() {
    clearTimeout(pushTimer);
    updateSyncBadge("syncing", "待同步...");
    pushTimer = setTimeout(() => {
      pushToCloud();
    }, 800);
  }

  async function syncWithCloud(silent = false) {
    if (!sbClient || !currentUser || isSyncing) return;
    isSyncing = true;
    updateSyncBadge("syncing", "同步中...");
    try {
      const { data, error } = await sbClient
        .from("user_vocab_progress")
        .select("*")
        .eq("user_id", currentUser.id)
        .maybeSingle();

      if (error) throw error;

      if (data) {
        state = mergeStates(state, data);
        rebuildVocab();
        saveState(true);
        updateCounts();
        if (!currentWord) renderCard(pickRandomWord());
      }
      await loadMyNickname();
      // Push merged state back to cloud
      isSyncing = false;
      await pushToCloud();
      if (!silent) {
        setFeedback(syncFeedback, "双向同步完成！本地与云端进度已合并。");
        showToast("☁️ 云端同步完成");
      }
    } catch (e) {
      console.warn("Cloud sync error:", e);
      isSyncing = false;
      updateSyncBadge("error", "同步失败");
      if (!silent) {
        setFeedback(syncFeedback, `同步失败：${e.message || "请检查网络或是否已运行建表 SQL"}`, true);
      }
    }
  }

  function renderAuthModalView(forceConfig = false) {
    authViewConfig.classList.add("hidden");
    authViewLogin.classList.add("hidden");
    authViewLoggedIn.classList.add("hidden");
    setFeedback(cfgFeedback, "");
    setFeedback(authFeedback, "");
    setFeedback(syncFeedback, "");

    const cfg = getSupabaseConfig();
    if (forceConfig || !cfg.url || !cfg.anonKey) {
      cfgUrlInput.value = cfg.url;
      cfgKeyInput.value = cfg.anonKey;
      authViewConfig.classList.remove("hidden");
      return;
    }

    if (currentUser) {
      profileEmail.textContent = currentUser.email || "已登录用户";
      profileSyncStatus.textContent = lastSyncTime
        ? `☁️ 上次同步：${lastSyncTime.toLocaleTimeString()}`
        : "☁️ 已开启自动云同步";
      authViewLoggedIn.classList.remove("hidden");
    } else {
      authViewLogin.classList.remove("hidden");
    }
  }

  function openAuthModal() {
    renderAuthModalView();
    authModalBackdrop.classList.remove("hidden");
  }

  function closeAuthModal() {
    authModalBackdrop.classList.add("hidden");
  }

  document.getElementById("btnAccount").addEventListener("click", openAuthModal);
  document.getElementById("btnCloseAuthModal").addEventListener("click", closeAuthModal);
  authModalBackdrop.addEventListener("click", (e) => {
    if (e.target === authModalBackdrop) closeAuthModal();
  });

  document.getElementById("btnEditConfig").addEventListener("click", () => {
    renderAuthModalView(true);
  });

  document.getElementById("btnSaveConfig").addEventListener("click", () => {
    const url = cfgUrlInput.value.trim();
    const anonKey = cfgKeyInput.value.trim();
    if (!url.startsWith("http") || !anonKey) {
      setFeedback(cfgFeedback, "请填写有效的 Supabase Project URL 和 Anon Key。", true);
      return;
    }
    if (!window.supabase) {
      setFeedback(cfgFeedback, "未能加载 Supabase SDK，请检查网络连接后刷新页面。", true);
      return;
    }
    localStorage.setItem(CFG_STORAGE_KEY, JSON.stringify({ url, anonKey }));
    if (initSupabase()) {
      renderAuthModalView();
      showToast("已连接 Supabase，请登录或注册");
    } else {
      setFeedback(cfgFeedback, "连接初始化失败，请检查 URL 和 Key 是否正确。", true);
    }
  });

  document.getElementById("btnLogin").addEventListener("click", async () => {
    if (!sbClient) return;
    const email = authEmailInput.value.trim();
    const password = authPasswordInput.value;
    if (!email || !password) {
      setFeedback(authFeedback, "请输入邮箱和密码。", true);
      return;
    }
    setFeedback(authFeedback, "正在登录...");
    const { data, error } = await sbClient.auth.signInWithPassword({ email, password });
    if (error) {
      setFeedback(authFeedback, `登录失败：${error.message}`, true);
      return;
    }
    currentUser = data.user;
    renderAuthModalView();
    await syncWithCloud(false);
  });

  document.getElementById("btnRegister").addEventListener("click", async () => {
    if (!sbClient) return;
    const email = authEmailInput.value.trim();
    const password = authPasswordInput.value;
    if (!email || password.length < 6) {
      setFeedback(authFeedback, "请输入有效邮箱，且密码至少 6 位。", true);
      return;
    }
    setFeedback(authFeedback, "正在注册...");
    const { data, error } = await sbClient.auth.signUp({ email, password });
    if (error) {
      setFeedback(authFeedback, `注册失败：${error.message}`, true);
      return;
    }
    if (data.session) {
      currentUser = data.user;
      renderAuthModalView();
      await syncWithCloud(false);
    } else {
      setFeedback(authFeedback, "注册成功！请前往邮箱点击验证链接后再登录（或在 Supabase 关闭邮箱验证）。");
    }
  });

  document.getElementById("btnSyncNow").addEventListener("click", () => {
    syncWithCloud(false);
  });

  document.getElementById("btnLogout").addEventListener("click", async () => {
    if (!sbClient) return;
    await sbClient.auth.signOut();
    currentUser = null;
    lastSyncTime = null;
    updateSyncBadge("offline", "登录同步");
    renderAuthModalView();
    showToast("已退出登录（本地进度仍保留）");
  });

  // Auto-pull latest progress when returning to this tab on another device
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && currentUser && sbClient) {
      syncWithCloud(true);
    }
  });

  // =========================================================================
  // Leaderboard (Today's Study Ranking + Public Nickname)
  // =========================================================================
  const leaderboardModalBackdrop = document.getElementById("leaderboardModalBackdrop");
  const lbDateBadge = document.getElementById("lbDateBadge");
  const lbLoggedInBox = document.getElementById("lbLoggedInBox");
  const lbLoggedOutBox = document.getElementById("lbLoggedOutBox");
  const lbNicknameInput = document.getElementById("lbNicknameInput");
  const lbNickFeedback = document.getElementById("lbNickFeedback");
  const lbListContainer = document.getElementById("lbListContainer");

  function getEffectiveNickname() {
    const saved = (state.nickname || "").trim();
    if (saved) return saved.slice(0, 24);
    if (currentUser && currentUser.id) {
      return `同学_${currentUser.id.slice(0, 4)}`;
    }
    return "背词达人";
  }

  async function loadMyNickname() {
    if (!sbClient || !currentUser) return;
    try {
      const { data } = await sbClient
        .from("leaderboard_profiles")
        .select("nickname")
        .eq("user_id", currentUser.id)
        .maybeSingle();
      if (data && data.nickname && data.nickname.trim()) {
        state.nickname = data.nickname.trim();
        saveState(true);
      }
    } catch {
      // ignore
    }
  }

  async function upsertLeaderboard(silent = true) {
    if (!sbClient || !currentUser) return false;
    const nick = getEffectiveNickname();
    const today = getTodayStr();
    const todayCnt = state.todayDate === today ? (state.todayCount || 0) : 0;
    const masteredCnt = Object.keys(state.mastered || {}).length;
    try {
      const { error } = await sbClient
        .from("leaderboard_profiles")
        .upsert(
          {
            user_id: currentUser.id,
            nickname: nick,
            today_date: today,
            today_count: todayCnt,
            total_mastered: masteredCnt,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id" }
        );
      if (error) throw error;
      return true;
    } catch (e) {
      console.warn("Leaderboard upsert failed:", e);
      if (!silent) {
        setFeedback(lbNickFeedback, `保存失败：${e.message || "请检查网络"}`, true);
      }
      return false;
    }
  }

  async function fetchLeaderboard() {
    const today = getTodayStr();
    lbDateBadge.textContent = today;
    if (!sbClient) {
      lbListContainer.innerHTML = `<p class="muted-tip">云同步未连接，请检查网络后重试。</p>`;
      return;
    }
    lbListContainer.innerHTML = `<p class="muted-tip">正在加载今日榜单...</p>`;
    try {
      const { data, error } = await sbClient
        .from("leaderboard_profiles")
        .select("user_id, nickname, today_count, total_mastered")
        .eq("today_date", today)
        .order("today_count", { ascending: false })
        .order("updated_at", { ascending: true })
        .limit(50);

      if (error) throw error;

      if (!data || data.length === 0) {
        lbListContainer.innerHTML = `<p class="muted-tip">今天还没有人上榜，快去刷第一个词抢占榜首吧！</p>`;
        return;
      }

      lbListContainer.innerHTML = "";
      data.forEach((row, idx) => {
        const isMe = Boolean(currentUser && row.user_id === currentUser.id);
        const rank = idx + 1;
        const rankIcon = rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : `#${rank}`;
        const el = document.createElement("div");
        el.className = `lb-row${isMe ? " is-me" : ""}`;
        el.innerHTML = `
          <div class="lb-rank">${rankIcon}</div>
          <div class="lb-user-info">
            <div class="lb-nickname">
              <span>${escapeHtml(row.nickname || "背词达人")}</span>
              ${isMe ? `<span class="lb-me-tag">我</span>` : ""}
            </div>
            <div class="lb-sub">累计已掌握 ${row.total_mastered || 0} 词</div>
          </div>
          <div class="lb-score">今日 ${row.today_count || 0} 词</div>
        `;
        lbListContainer.appendChild(el);
      });
    } catch (e) {
      console.warn("Fetch leaderboard failed:", e);
      lbListContainer.innerHTML = `<p class="muted-tip">加载排行榜失败：${escapeHtml(e.message || "网络异常")}</p>`;
    }
  }

  async function openLeaderboardModal() {
    setFeedback(lbNickFeedback, "");
    leaderboardModalBackdrop.classList.remove("hidden");
    if (currentUser) {
      lbLoggedInBox.classList.remove("hidden");
      lbLoggedOutBox.classList.add("hidden");
      lbNicknameInput.value = state.nickname || getEffectiveNickname();
      await upsertLeaderboard(true);
    } else {
      lbLoggedInBox.classList.add("hidden");
      lbLoggedOutBox.classList.remove("hidden");
    }
    await fetchLeaderboard();
  }

  function closeLeaderboardModal() {
    leaderboardModalBackdrop.classList.add("hidden");
  }

  document.getElementById("btnLeaderboard").addEventListener("click", openLeaderboardModal);
  document.getElementById("btnCloseLeaderboard").addEventListener("click", closeLeaderboardModal);
  leaderboardModalBackdrop.addEventListener("click", (e) => {
    if (e.target === leaderboardModalBackdrop) closeLeaderboardModal();
  });

  document.getElementById("btnLbGoLogin").addEventListener("click", () => {
    closeLeaderboardModal();
    openAuthModal();
  });

  document.getElementById("btnRefreshLeaderboard").addEventListener("click", async () => {
    if (currentUser) await upsertLeaderboard(true);
    await fetchLeaderboard();
    showToast("🏆 排行榜已刷新");
  });

  document.getElementById("btnSaveNickname").addEventListener("click", async () => {
    const nick = lbNicknameInput.value.trim();
    if (!nick) {
      setFeedback(lbNickFeedback, "昵称不能为空哦。", true);
      return;
    }
    if (nick.length > 24) {
      setFeedback(lbNickFeedback, "昵称最多 24 个字符。", true);
      return;
    }
    state.nickname = nick;
    saveState(true);
    setFeedback(lbNickFeedback, "正在保存...");
    const ok = await upsertLeaderboard(false);
    if (ok) {
      setFeedback(lbNickFeedback, "昵称已更新，所有人都能看到了！");
      showToast(`已更新昵称：${nick}`);
      await fetchLeaderboard();
    }
  });

  // Deck Switcher
  deckSelect.addEventListener("change", () => {
    state.activeDeck = deckSelect.value;
    recentQueue = [];
    undoStack = [];
    rebuildVocab();
    saveState(true);
    updateCounts();
    renderCard(pickRandomWord());
    const label = state.activeDeck === "daily" ? "💬 日常高频词库" : "📚 考研词汇词库";
    showToast(`已切换至 ${label}`);
  });

  // Init
  applyTheme(state.theme);
  applyAutoSpeakUI();
  deckSelect.value = state.activeDeck || "kaoyan";
  rebuildVocab();
  updateCounts();
  renderCard(pickRandomWord());
  initSupabase();
})();
