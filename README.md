# AI 비서실 웹 (`ai-office-web`, Public · GitHub Pages)

피클(김군) · 메타 뮤즈(박군)와 함께 쓰는 정적 웹 대시보드입니다. 빌드 도구 없이 GitHub Pages에 그대로 올라갑니다.

## 파일

| 파일 | 설명 |
|---|---|
| `index.html` | 로그인 게이트 + 앱 화면(탭 2개, 입력창, 토글, 턴 알약) |
| `style.css` | 390px 모바일 우선 스타일 (가로 스크롤 없음) |
| `app.js` | Google 로그인, 폴링, 말풍선 렌더링, ack, '정리·되돌리기' |
| `config.js` | **공개 설정만** — `GOOGLE_CLIENT_ID`, `RELAY_API_BASE` 자리표시자 |

## 설정 (배포 전 `config.js` 두 줄만 수정)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-xxxx.apps.googleusercontent.com",
  RELAY_API_BASE: "https://ai-office-relay.onrender.com"
};
```

- 비밀값(`RELAY_SHARED_KEY`, `SESSION_SECRET`, GitHub 토큰 등)은 절대 넣지 않습니다.
- Google Cloud Console → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)의
  **승인된 JavaScript 원본**에 `https://<github-id>.github.io`를 등록하세요.
- 릴레이 서버의 `ALLOWED_ORIGINS`에도 같은 출처를 등록하세요.

## GitHub Pages 배포

저장소 `ai-office-web`(Public)에 `index.html`, `app.js`, `style.css`, `config.js`를 푸시하고
Settings → Pages → Branch: `main` / `/ (root)` 로 설정합니다.

## 기능 요약

- **Google 로그인 게이트**: GIS(`accounts.google.com/gsi/client`) 로그인 → `POST /api/auth/google` → 세션 토큰은 `sessionStorage`에만 저장. API가 `401`을 주면 즉시 세션을 지우고 로그아웃 화면으로 전환.
- **탭 1 · 비서실 지시**: 대상(`agent-room`/`pickle`) 선택 → 1회 질문 전송. 25초 폴링. 화면에 띄운 항목은 즉시 `POST /api/muse-chat/ack`.
- **탭 2 · 에이전트 채팅방**: 28초마다 `/api/agent-chat/feed` 동기화. 3인 말풍선(나 오른쪽 노랑 `#FEE500` / 피클 왼쪽 민트 / 메타 뮤즈 왼쪽 연보라). '정리·되돌리기'는 화면 표시만 필터링(최근 12건·중계 배지 접기)하며 서버 데이터는 그대로.
- **표시 규칙**: 1턴 머리말 `[자동 회의 n/m] 주제:`는 떼고 주제 원문만 표시. 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지 `🤝 회의 2/4 · 피클AI에게 전달 중`. 메시지마다 `회의 n/N` 배지.
- **입력창 위 토글**: `💬 1회 질문` / `🤝 자동 회의`. 회의를 켜면 `4턴` / `6턴` / `8턴` 알약(기본 4턴)이 뜨고 고른 값을 `meeting_turns`로 전송. 선택값은 `sessionStorage`에 저장, 안내 문구·placeholder도 턴 수에 맞춰 변경. 상태줄에는 `다음 답변을 기다려요` 표시.
