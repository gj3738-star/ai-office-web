/* AI 비서실 웹 (GitHub Pages 정적 웹)
 * - Google 로그인 게이트(GIS + POST /api/auth/google), 세션 토큰은 sessionStorage에만 저장
 * - 401 응답 시 즉시 세션을 지우고 로그아웃 화면으로 전환
 * - 탭 1 "비서실 지시": 대상(agent-room/pickle) 선택 + 1회 질문/자동 회의(4·6·8턴), 25초 폴링, 표시 즉시 ack
 * - 탭 2 "에이전트 채팅방": 28초마다 /api/agent-chat/feed 동기화, 3인 말풍선, '정리·되돌리기'는 화면 표시만 필터링
 */
(function () {
  "use strict";

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var API_BASE = String(CONFIG.RELAY_API_BASE || "").trim().replace(/\/+$/, "");
  var GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "").trim();

  var SESSION_KEY = "aiOfficeSession"; // 세션 토큰은 sessionStorage에만 저장
  var MODE_KEY = "aiOfficeComposerMode";
  var TURNS_KEY = "aiOfficeMeetingTurns";
  var TARGET_KEY = "aiOfficeTarget";

  var POLL_INSTRUCTIONS_MS = 25000; // 비서실 지시 탭: 25초
  var POLL_ROOM_MS = 28000; // 에이전트 채팅방 탭: 28초
  var TIDY_LIMIT = 12; // 정리 모드에서 화면에 표시할 최근 건수(표시 전용)

  var VALID_TURNS = [4, 6, 8];

  // DOM
  var loginGateEl = null;
  var loginStatusEl = null;
  var googleBtnEl = null;
  var appEl = null;
  var userEmailEl = null;
  var logoutBtnEl = null;
  var tabButtons = [];
  var panelInstructionsEl = null;
  var panelRoomEl = null;
  var messagesInstructionsEl = null;
  var messagesRoomEl = null;
  var statusLineEl = null;
  var targetSelectEl = null;
  var modeSingleBtn = null;
  var modeMeetingBtn = null;
  var meetingOptionsEl = null;
  var meetingHintEl = null;
  var turnPills = [];
  var messageInputEl = null;
  var sendBtnEl = null;
  var roomInfoEl = null;
  var tidyBtnEl = null;
  var toastEl = null;

  // 상태
  var currentTab = "instructions";
  var feedItems = [];
  var renderedItemIds = new Set();
  var ackInFlight = new Set();
  var ackFailed = new Set();
  var composerMode = "single";
  var meetingTurns = 4;
  var selectedTarget = "agent-room";
  var tidyRoom = false;
  var sending = false;
  var feedFetchInFlight = false;
  var pollTimer = null;
  var lastInstructionsPoll = 0;
  var lastRoomPoll = 0;
  var googleInitialized = false;
  var toastTimer = null;

  // ---------- sessionStorage 헬퍼 ----------
  function storageGet(key) {
    try {
      return window.sessionStorage.getItem(key);
    } catch (err) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      window.sessionStorage.setItem(key, value);
    } catch (err) {
      /* 저장 불가 환경은 무시 */
    }
  }

  function storageRemove(key) {
    try {
      window.sessionStorage.removeItem(key);
    } catch (err) {
      /* ignore */
    }
  }

  function getSession() {
    var raw = storageGet(SESSION_KEY);
    if (!raw) return null;
    try {
      var session = JSON.parse(raw);
      if (!session || !session.token) {
        clearSession();
        return null;
      }
      if (session.expires_at) {
        var exp = Date.parse(session.expires_at);
        if (!isNaN(exp) && exp <= Date.now()) {
          clearSession();
          return null;
        }
      }
      return session;
    } catch (err) {
      clearSession();
      return null;
    }
  }

  function saveSession(session) {
    storageSet(SESSION_KEY, JSON.stringify(session));
  }

  function clearSession() {
    storageRemove(SESSION_KEY);
  }

  // ---------- 설정 확인 ----------
  function isPlaceholder(value) {
    var v = String(value || "").trim();
    return !v || v.indexOf("YOUR") !== -1 || v.indexOf("your") !== -1;
  }

  // ---------- API 요청 ----------
  function apiFetch(path, options) {
    var opts = options || {};
    var session = getSession();
    var headers = { Accept: "application/json" };
    if (opts.headers) {
      Object.keys(opts.headers).forEach(function (k) {
        headers[k] = opts.headers[k];
      });
    }
    if (session && session.token) {
      headers.Authorization = "Bearer " + session.token;
    }
    var fetchOptions = {
      method: opts.method || "GET",
      headers: headers,
      cache: "no-store",
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(opts.body);
    }

    return fetch(API_BASE + path, fetchOptions).then(
      function (response) {
        if (response.status === 401) {
          handleUnauthorized();
          var unauth = new Error("세션이 만료됐어요. 다시 로그인해 주세요.");
          unauth.code = "UNAUTHORIZED";
          throw unauth;
        }
        return response
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!response.ok) {
              var detail = data && data.detail !== undefined ? data.detail : null;
              var message =
                typeof detail === "string"
                  ? detail
                  : detail && detail.message
                  ? detail.message
                  : "요청에 실패했어요 (" + response.status + ")";
              var err = new Error(message);
              err.code = "HTTP_" + response.status;
              err.status = response.status;
              err.detail = detail;
              throw err;
            }
            return data;
          });
      },
      function () {
        var netErr = new Error("서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.");
        netErr.code = "NETWORK";
        throw netErr;
      }
    );
  }

  function handleUnauthorized() {
    clearSession();
    stopPolling();
    feedItems = [];
    renderedItemIds = new Set();
    ackInFlight.clear();
    ackFailed.clear();
    if (messagesInstructionsEl) messagesInstructionsEl.textContent = "";
    if (messagesRoomEl) messagesRoomEl.textContent = "";
    showGate("세션이 만료됐어요. 다시 로그인해 주세요.");
  }

  // ---------- 로그인 게이트 ----------
  function setLoginStatus(text) {
    if (loginStatusEl) loginStatusEl.textContent = text || "";
  }

  function showGate(message) {
    if (appEl) appEl.classList.add("hidden");
    if (loginGateEl) loginGateEl.classList.remove("hidden");
    setLoginStatus(message || "");
    googleInitialized = false;
    setupGoogleWhenReady(0);
  }

  function setupGoogleWhenReady(attempt) {
    var tries = typeof attempt === "number" ? attempt : 0;
    if (getSession()) return;
    if (isPlaceholder(GOOGLE_CLIENT_ID)) {
      setLoginStatus("config.js의 GOOGLE_CLIENT_ID를 먼저 설정해 주세요.");
      return;
    }
    var gis = window.google && window.google.accounts && window.google.accounts.id;
    if (!gis) {
      if (tries < 40) {
        window.setTimeout(function () {
          setupGoogleWhenReady(tries + 1);
        }, 200);
      } else {
        setLoginStatus("Google 로그인 스크립트를 불러오지 못했어요. 네트워크 확인 후 새로고침해 주세요.");
      }
      return;
    }
    if (googleInitialized) return;
    googleInitialized = true;
    try {
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleGoogleCredential,
        ux_mode: "popup",
      });
      googleBtnEl.textContent = "";
      window.google.accounts.id.renderButton(googleBtnEl, {
        theme: "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        width: 280,
      });
    } catch (err) {
      googleInitialized = false;
      setLoginStatus("Google 로그인 초기화에 실패했어요: " + (err && err.message ? err.message : ""));
    }
  }

  function handleGoogleCredential(response) {
    var credential = response && response.credential;
    if (!credential) {
      setLoginStatus("Google 로그인 응답을 받지 못했어요. 다시 시도해 주세요.");
      return;
    }
    if (isPlaceholder(API_BASE)) {
      setLoginStatus("config.js의 RELAY_API_BASE를 먼저 설정해 주세요.");
      return;
    }
    setLoginStatus("로그인 확인 중…");
    fetch(API_BASE + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ id_token: credential }),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!res.ok) {
              if (res.status === 403) {
                setLoginStatus("허용된 계정이 아니에요. 등록된 Google 계정으로 로그인해 주세요.");
              } else if (res.status === 401) {
                setLoginStatus("Google 로그인 확인에 실패했어요. 다시 시도해 주세요.");
              } else {
                setLoginStatus("로그인에 실패했어요 (" + res.status + "). 잠시 후 다시 시도해 주세요.");
              }
              return;
            }
            if (!data || !data.token) {
              setLoginStatus("로그인 응답이 올바르지 않아요.");
              return;
            }
            saveSession({
              token: data.token,
              email: data.email || "",
              expires_at: data.expires_at || "",
            });
            setLoginStatus("");
            enterApp();
          });
      })
      .catch(function () {
        setLoginStatus("서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.");
      });
  }

  function logout(message) {
    clearSession();
    stopPolling();
    feedItems = [];
    renderedItemIds = new Set();
    ackInFlight.clear();
    ackFailed.clear();
    if (messagesInstructionsEl) messagesInstructionsEl.textContent = "";
    if (messagesRoomEl) messagesRoomEl.textContent = "";
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        if (window.google.accounts.id.disableAutoSelect) {
          window.google.accounts.id.disableAutoSelect();
        }
      } catch (err) {
        /* ignore */
      }
    }
    showGate(message || "로그아웃했어요.");
  }

  function enterApp() {
    var session = getSession();
    if (!session) {
      showGate();
      return;
    }
    loginGateEl.classList.add("hidden");
    appEl.classList.remove("hidden");
    userEmailEl.textContent = session.email || "";
    feedItems = [];
    renderedItemIds = new Set();
    ackInFlight.clear();
    ackFailed.clear();
    tidyRoom = false;
    tidyBtnEl.textContent = "정리";
    tidyBtnEl.setAttribute("aria-pressed", "false");
    lastInstructionsPoll = 0;
    lastRoomPoll = 0;
    updateComposerUI();
    renderActivePanel(true);
    updateStatusLine();
    startPolling();
  }

  // ---------- 폴링 ----------
  function startPolling() {
    stopPolling();
    var now = Date.now();
    if (currentTab === "room") lastRoomPoll = now;
    else lastInstructionsPoll = now;
    fetchFeedAndRender({ forceScroll: true });
    pollTimer = window.setInterval(pollTick, 1000);
  }

  function stopPolling() {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function pollTick() {
    if (!getSession()) return;
    if (document.visibilityState === "hidden") return;
    var now = Date.now();
    if (currentTab === "instructions") {
      if (now - lastInstructionsPoll >= POLL_INSTRUCTIONS_MS) {
        lastInstructionsPoll = now;
        fetchFeedAndRender();
      }
    } else if (currentTab === "room") {
      if (now - lastRoomPoll >= POLL_ROOM_MS) {
        lastRoomPoll = now;
        fetchFeedAndRender();
      }
    }
  }

  function fetchFeedAndRender(options) {
    if (!getSession() || feedFetchInFlight) return Promise.resolve();
    feedFetchInFlight = true;
    return apiFetch("/api/agent-chat/feed")
      .then(function (data) {
        if (Array.isArray(data)) feedItems = data;
        else if (data && Array.isArray(data.items)) feedItems = data.items;
        else feedItems = [];
        renderActivePanel(Boolean(options && options.forceScroll));
        updateStatusLine();
        ackDisplayedItems();
      })
      .catch(function (err) {
        if (err && err.code === "UNAUTHORIZED") return;
        if (currentTab === "instructions") {
          statusLineEl.textContent = "⚠ 연결 오류: " + (err && err.message ? err.message : "서버에 연결하지 못했어요");
        }
      })
      .then(function () {
        feedFetchInFlight = false;
      });
  }

  // ---------- 표시 즉시 ack ----------
  function ackDisplayedItems() {
    if (!getSession()) return;
    if (document.visibilityState === "hidden") return;
    feedItems.forEach(function (item) {
      if (!item || !item.id) return;
      if (!renderedItemIds.has(item.id)) return;
      if (item.acked !== false) return;
      if (ackInFlight.has(item.id) || ackFailed.has(item.id)) return;
      ackInFlight.add(item.id);
      apiFetch("/api/muse-chat/ack", { method: "POST", body: { id: item.id } })
        .then(function () {
          item.acked = true;
        })
        .catch(function (err) {
          if (err && err.code !== "UNAUTHORIZED") ackFailed.add(item.id);
        })
        .then(function () {
          ackInFlight.delete(item.id);
        });
    });
  }

  // ---------- 메시지 가공 ----------
  function stripMeetingHeader(text) {
    var raw = String(text || "");
    var lines = raw.split("\n");
    var match = lines[0].match(/^\[자동 회의\s+(\d+)\s*\/\s*(\d+)\]\s*(?:주제\s*[:：]\s*)?(.*)$/);
    if (!match) {
      return { text: raw.trim(), turn: null, max: null };
    }
    var tail = lines.slice(1);
    var body = "";
    if (match[3]) body = [match[3]].concat(tail).join("\n").trim();
    else body = tail.join("\n").trim();
    return { text: body, turn: Number(match[1]), max: Number(match[2]) };
  }

  function targetLabel(source) {
    if (source === "pickle") return "피클AI";
    if (source === "agent-room") return "메타 뮤즈";
    if (source === "web") return "웹";
    return "상대";
  }

  function speakerInfo(source) {
    if (source === "pickle") {
      return { cls: "pickle", avatar: "피", name: "피클 (김군)" };
    }
    if (source === "agent-room") {
      return { cls: "muse", avatar: "뮤", name: "메타 뮤즈 (박군)" };
    }
    return { cls: "pickle", avatar: "피", name: "피클 (김군)" };
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (err) {
      return "";
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeMeetingChip(turn, max) {
    return el("span", "meeting-chip", "회의 " + turn + "/" + max);
  }

  // ---------- 대화 렌더링 ----------
  function renderActivePanel(forceScroll) {
    if (currentTab === "instructions") {
      renderedItemIds = renderConversation(messagesInstructionsEl, {
        tidy: false,
        forceScroll: Boolean(forceScroll),
        emptyText: "아직 보낸 지시가 없어요.\n아래에서 질문을 보내 보세요.",
      });
    } else {
      renderedItemIds = renderConversation(messagesRoomEl, {
        tidy: tidyRoom,
        forceScroll: Boolean(forceScroll),
        emptyText: "에이전트 채팅방에 아직 대화가 없어요.",
      });
      updateRoomInfo();
    }
  }

  function renderConversation(container, opts) {
    if (!container) return new Set();
    var nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    var renderedIds = new Set();
    container.textContent = "";

    var items = feedItems.slice();
    if (opts.tidy) {
      items = items.slice(-TIDY_LIMIT);
      container.appendChild(el("div", "tidy-note", "정리됨 · 최근 " + TIDY_LIMIT + "건만 표시 중 (되돌리기로 전체 보기)"));
    }

    if (items.length === 0) {
      container.appendChild(el("div", "empty-state", opts.emptyText || "아직 대화가 없어요."));
      return renderedIds;
    }

    items.forEach(function (item) {
      if (!item) return;
      var isMeeting = Boolean(item.meeting_id);
      var turn = Number(item.turn_index || 1);
      var max = Number(item.max_turns || 1);
      var isRelay = isMeeting && turn >= 2;
      var isDone = item.status === "done";

      if (isRelay) {
        // 2턴 이후 중계문: 노란 말풍선 대신 가운데 한 줄 배지로 접어 표시(펼치기 없음)
        if (!opts.tidy) {
          var badgeRow = el("div", "relay-row");
          badgeRow.appendChild(
            el("div", "relay-badge", "🤝 회의 " + turn + "/" + max + " · " + targetLabel(item.source) + "에게 전달 중")
          );
          container.appendChild(badgeRow);
          renderedIds.add(item.id);
        } else if (item.reply) {
          renderedIds.add(item.id);
        }
      } else {
        // 사용자(나) 말풍선 — 오른쪽 노란색 (#FEE500), 1턴 머리말은 떼고 주제 원문만 표시
        var parsed = stripMeetingHeader(item.message);
        var row = el("div", "msg-row me");
        var wrap = el("div", "bubble-wrap");
        var nameLine = el("div", "name-line");
        nameLine.appendChild(el("span", "name-text", "나"));
        if (isMeeting) nameLine.appendChild(makeMeetingChip(turn, max));
        nameLine.appendChild(el("span", "target-chip", "→ " + targetLabel(item.source)));
        wrap.appendChild(nameLine);
        wrap.appendChild(el("div", "bubble me", parsed.text || item.message || ""));

        var meta = el("div", "meta-line");
        var timeText = formatTime(item.created_at);
        if (timeText) meta.appendChild(el("span", "time", timeText));
        if (!isDone) meta.appendChild(el("span", "waiting-pill", "답변 대기 중…"));
        wrap.appendChild(meta);

        row.appendChild(wrap);
        row.appendChild(el("div", "avatar me", "나"));
        container.appendChild(row);
        renderedIds.add(item.id);
      }

      if (item.reply) {
        // 상대 말풍선 — 피클(김군) 민트 / 메타 뮤즈(박군) 연보라, 왼쪽
        var speaker = speakerInfo(item.source);
        var replyRow = el("div", "msg-row other");
        replyRow.appendChild(el("div", "avatar " + speaker.cls, speaker.avatar));
        var replyWrap = el("div", "bubble-wrap");
        var replyName = el("div", "name-line");
        replyName.appendChild(el("span", "name-text", speaker.name));
        if (isMeeting) replyName.appendChild(makeMeetingChip(turn, max));
        replyWrap.appendChild(replyName);
        replyWrap.appendChild(el("div", "bubble " + speaker.cls, item.reply));
        var replyMeta = el("div", "meta-line");
        var replyTime = formatTime(item.replied_at || item.created_at);
        if (replyTime) replyMeta.appendChild(el("span", "time", replyTime));
        replyWrap.appendChild(replyMeta);
        replyRow.appendChild(replyWrap);
        container.appendChild(replyRow);
        renderedIds.add(item.id);
      }
    });

    if (opts.forceScroll || nearBottom) {
      container.scrollTop = container.scrollHeight;
    }
    return renderedIds;
  }

  function updateStatusLine() {
    if (!statusLineEl) return;
    var pending = feedItems.filter(function (it) {
      return it && it.status === "pending";
    });
    if (pending.length === 0) {
      statusLineEl.textContent = feedItems.length
        ? "✅ 확인할 메시지가 없어요"
        : "아직 보낸 지시가 없어요. 아래에서 질문을 보내 보세요.";
      return;
    }
    var p = pending[pending.length - 1];
    var turn = Number(p.turn_index || 1);
    var max = Number(p.max_turns || 1);
    var who = p.source === "pickle" ? "피클" : p.source === "agent-room" ? "메타 뮤즈" : "상대";
    if (p.meeting_id && max >= 2) {
      statusLineEl.textContent = "⏳ 회의 " + turn + "/" + max + " · " + who + "의 다음 답변을 기다려요";
    } else {
      statusLineEl.textContent = "⏳ " + who + "의 다음 답변을 기다려요";
    }
  }

  function updateRoomInfo() {
    if (!roomInfoEl) return;
    var prefix = tidyRoom ? "정리됨(최근 " + TIDY_LIMIT + "건) · " : "";
    roomInfoEl.textContent = "28초마다 동기화 · " + prefix + "총 " + feedItems.length + "건";
  }

  // ---------- 탭 전환 ----------
  function switchTab(tab) {
    currentTab = tab === "room" ? "room" : "instructions";
    tabButtons.forEach(function (btn) {
      var active = btn.getAttribute("data-tab") === currentTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    panelInstructionsEl.classList.toggle("hidden", currentTab !== "instructions");
    panelRoomEl.classList.toggle("hidden", currentTab !== "room");
    renderActivePanel(true);
    updateStatusLine();
    if (getSession()) {
      if (currentTab === "instructions") lastInstructionsPoll = Date.now();
      else lastRoomPoll = Date.now();
      fetchFeedAndRender({ forceScroll: true }).then(function () {
        ackDisplayedItems();
      });
    }
  }

  // ---------- 입력창(토글·턴 알약·대상) ----------
  function loadComposerPrefs() {
    var mode = storageGet(MODE_KEY);
    composerMode = mode === "meeting" ? "meeting" : "single";
    var turns = parseInt(storageGet(TURNS_KEY) || "", 10);
    meetingTurns = VALID_TURNS.indexOf(turns) !== -1 ? turns : 4;
    var target = storageGet(TARGET_KEY);
    selectedTarget = target === "pickle" || target === "agent-room" ? target : "agent-room";
    if (targetSelectEl) targetSelectEl.value = selectedTarget;
  }

  function saveComposerPrefs() {
    storageSet(MODE_KEY, composerMode);
    storageSet(TURNS_KEY, String(meetingTurns));
    storageSet(TARGET_KEY, selectedTarget);
  }

  function setComposerMode(mode) {
    composerMode = mode === "meeting" ? "meeting" : "single";
    saveComposerPrefs();
    updateComposerUI();
  }

  function updateComposerUI() {
    if (!modeSingleBtn || !modeMeetingBtn) return;
    var singleActive = composerMode !== "meeting";
    modeSingleBtn.classList.toggle("active", singleActive);
    modeMeetingBtn.classList.toggle("active", !singleActive);
    modeSingleBtn.setAttribute("aria-pressed", singleActive ? "true" : "false");
    modeMeetingBtn.setAttribute("aria-pressed", !singleActive ? "true" : "false");

    meetingOptionsEl.classList.toggle("hidden", singleActive);
    turnPills.forEach(function (pill) {
      var active = parseInt(pill.getAttribute("data-turns"), 10) === meetingTurns;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-pressed", active ? "true" : "false");
    });

    if (targetSelectEl) {
      targetSelectEl.disabled = !singleActive;
      targetSelectEl.title = singleActive ? "" : "자동 회의는 메타 뮤즈(agent-room)부터 시작해요";
    }

    if (!singleActive) {
      messageInputEl.placeholder = meetingTurns + "턴 자동 회의 주제를 입력하세요 (예: 주말 콘텐츠 기획)";
      meetingHintEl.textContent =
        "메타 뮤즈부터 시작해 " + meetingTurns + "턴 동안 피클과 번갈아 이야기해요. · 총 " + meetingTurns + "턴";
    } else {
      var who = selectedTarget === "pickle" ? "피클(김군)" : "메타 뮤즈(박군)";
      messageInputEl.placeholder = who + "에게 1회 질문을 입력하세요";
      meetingHintEl.textContent = "";
    }
  }

  function autoResizeInput() {
    if (!messageInputEl) return;
    messageInputEl.style.height = "auto";
    messageInputEl.style.height = Math.min(messageInputEl.scrollHeight, 120) + "px";
  }

  function sendMessage() {
    if (sending) return;
    if (!getSession()) {
      handleUnauthorized();
      return;
    }
    var text = messageInputEl.value.trim();
    if (!text) {
      showToast("질문 내용을 입력해 주세요.");
      messageInputEl.focus();
      return;
    }
    if (isPlaceholder(API_BASE)) {
      showToast("config.js의 RELAY_API_BASE를 먼저 설정해 주세요.");
      return;
    }

    var payload = { message: text };
    if (composerMode === "meeting") {
      payload.meeting_turns = meetingTurns;
    } else {
      payload.meeting_turns = 1;
      payload.target = selectedTarget;
    }

    sending = true;
    sendBtnEl.disabled = true;
    sendBtnEl.textContent = "전송 중";

    apiFetch("/api/muse-chat/send", { method: "POST", body: payload })
      .then(function () {
        messageInputEl.value = "";
        autoResizeInput();
        lastInstructionsPoll = Date.now();
        return fetchFeedAndRender({ forceScroll: true }).then(function () {
          statusLineEl.textContent = "⏳ 다음 답변을 기다려요";
        });
      })
      .catch(function (err) {
        if (err && err.code !== "UNAUTHORIZED") {
          showToast((err && err.message) || "전송에 실패했어요.");
        }
      })
      .then(function () {
        sending = false;
        sendBtnEl.disabled = false;
        sendBtnEl.textContent = "전송";
      });
  }

  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.remove("hidden");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toastEl.classList.add("hidden");
    }, 3200);
  }

  // ---------- 초기화 ----------
  function cacheDom() {
    loginGateEl = document.getElementById("login-gate");
    loginStatusEl = document.getElementById("login-status");
    googleBtnEl = document.getElementById("google-btn");
    appEl = document.getElementById("app");
    userEmailEl = document.getElementById("user-email");
    logoutBtnEl = document.getElementById("logout-btn");
    tabButtons = Array.prototype.slice.call(document.querySelectorAll(".tab"));
    panelInstructionsEl = document.getElementById("panel-instructions");
    panelRoomEl = document.getElementById("panel-room");
    messagesInstructionsEl = document.getElementById("instructions-messages");
    messagesRoomEl = document.getElementById("room-messages");
    statusLineEl = document.getElementById("instructions-status");
    targetSelectEl = document.getElementById("target-select");
    modeSingleBtn = document.getElementById("mode-single");
    modeMeetingBtn = document.getElementById("mode-meeting");
    meetingOptionsEl = document.getElementById("meeting-options");
    meetingHintEl = document.getElementById("meeting-hint");
    turnPills = Array.prototype.slice.call(document.querySelectorAll(".turn-pill"));
    messageInputEl = document.getElementById("message-input");
    sendBtnEl = document.getElementById("send-btn");
    roomInfoEl = document.getElementById("room-info");
    tidyBtnEl = document.getElementById("tidy-btn");
    toastEl = document.getElementById("toast");
  }

  function bindEvents() {
    logoutBtnEl.addEventListener("click", function () {
      logout("로그아웃했어요.");
    });

    tabButtons.forEach(function (btn) {
      btn.addEventListener("click", function () {
        switchTab(btn.getAttribute("data-tab"));
      });
    });

    modeSingleBtn.addEventListener("click", function () {
      setComposerMode("single");
    });
    modeMeetingBtn.addEventListener("click", function () {
      setComposerMode("meeting");
    });

    turnPills.forEach(function (pill) {
      pill.addEventListener("click", function () {
        var turns = parseInt(pill.getAttribute("data-turns"), 10);
        meetingTurns = VALID_TURNS.indexOf(turns) !== -1 ? turns : 4;
        saveComposerPrefs();
        updateComposerUI();
      });
    });

    targetSelectEl.addEventListener("change", function () {
      selectedTarget = targetSelectEl.value === "pickle" ? "pickle" : "agent-room";
      saveComposerPrefs();
      updateComposerUI();
    });

    sendBtnEl.addEventListener("click", sendMessage);

    messageInputEl.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendMessage();
      }
    });
    messageInputEl.addEventListener("input", autoResizeInput);

    // '정리·되돌리기': 화면 표시만 필터링(서버 데이터/상태는 건드리지 않음)
    tidyBtnEl.addEventListener("click", function () {
      tidyRoom = !tidyRoom;
      tidyBtnEl.textContent = tidyRoom ? "되돌리기" : "정리";
      tidyBtnEl.setAttribute("aria-pressed", tidyRoom ? "true" : "false");
      renderActivePanel(false);
      if (tidyRoom) messagesRoomEl.scrollTop = messagesRoomEl.scrollHeight;
      ackDisplayedItems();
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      if (!getSession()) return;
      if (currentTab === "instructions") lastInstructionsPoll = Date.now();
      else lastRoomPoll = Date.now();
      fetchFeedAndRender();
      ackDisplayedItems();
    });
  }

  function init() {
    cacheDom();
    loadComposerPrefs();
    bindEvents();
    updateComposerUI();

    window.__onGoogleScriptLoad = function () {
      if (!getSession()) setupGoogleWhenReady(0);
    };

    if (getSession()) {
      enterApp();
    } else {
      showGate("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
