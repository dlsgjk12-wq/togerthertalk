# 앙스타 수다방

앙스타 팬들이 공개 채팅방과 질문방에서 이야기하는 웹사이트예요.
GitHub + Cloudflare(무료) + Google 로그인(무료)으로 돌아가요.

## 구조

| 파일 | 하는 일 |
|---|---|
| `public/index.html` | 화면 (디자인, 대화상자) |
| `public/app.js` | 화면 동작 (로그인, 채팅, 질문방, 신고·차단, 운영자) |
| `public/cp.js` | 캐릭터 목록, CP 줄임말·초성 인식, 연락처 차단 — 서버와 화면이 같이 씀 |
| `worker.js` | 서버 API + 채팅방 실시간 연결(Durable Object) + 24시간 자동 삭제 |
| `schema.sql` | 데이터베이스(D1) 표 만들기 |
| `wrangler.toml` | Cloudflare 설정 |

## 처음 올리는 순서 (컴퓨터 없이 웹에서도 가능)

### 1. GitHub에 올리기
1. GitHub에서 새 저장소(Repository)를 만들어요. 이름 예: `ansta-chat`
2. 저장소 화면에서 **Add file → Upload files**를 누르고, 이 폴더 안의 파일과 폴더(`public`, `worker.js`, `schema.sql`, `wrangler.toml`, `package.json`, `README.md`)를 그대로 끌어다 놓고 **Commit changes**를 눌러요.

### 2. 데이터베이스(D1) 만들기
1. Cloudflare에 가입하고 대시보드에서 **Storage & databases → D1 SQL database → Create**를 눌러요. 이름은 `ansta-chat`.
2. 만든 데이터베이스의 **Console** 탭에 `schema.sql` 내용을 전부 붙여넣고 실행해요.
3. 데이터베이스 화면에 보이는 **Database ID**를 복사해서, GitHub에서 `wrangler.toml`의 `여기에-D1-데이터베이스-ID` 자리에 붙여넣어요.

### 3. Cloudflare에 배포하기
1. 대시보드에서 **Compute → Workers & Pages → Create → Import a repository**를 누르고 GitHub를 연결해요.
2. `ansta-chat` 저장소를 고르고 그대로 **Deploy**를 눌러요.
3. 배포가 끝나면 `https://ansta-chat.내계정.workers.dev` 같은 주소가 생겨요. 이 주소를 복사해 두세요.
4. 만든 Worker의 **Settings → Variables and Secrets → Add**에서 세 개를 넣어요.
   - `SESSION_SECRET` — 종류 **Secret**, 값: 아무도 모르는 긴 문자열 (비밀번호 생성기로 만든 40자 등)
   - `ADMIN_EMAILS` — 종류 **Text**, 값: 운영자 탭을 볼 내 구글 이메일
   - `GOOGLE_CLIENT_ID` — 종류 **Text**, 값: 4단계에서 만드는 클라이언트 ID (나중에 넣어도 돼요)

이후에는 GitHub에 파일을 고쳐 올릴 때마다 자동으로 다시 배포돼요.

### 4. Google 로그인 만들기
1. https://console.cloud.google.com 에서 새 프로젝트를 만들어요.
2. **Google 인증 플랫폼(OAuth 동의 화면)** 을 설정해요. 앱 이름 `앙스타 수다방`, 사용자 유형 **외부**.
3. **클라이언트 → 클라이언트 만들기 → 웹 애플리케이션**을 골라요.
   - **승인된 JavaScript 원본**에 3단계의 주소(`https://ansta-chat.내계정.workers.dev`)를 넣어요.
4. 만들어진 **클라이언트 ID**를 Cloudflare Worker의 `GOOGLE_CLIENT_ID` 변수에 넣고 저장(Deploy)해요.
5. 동의 화면을 **게시(프로덕션)** 상태로 바꿔야 다른 사람도 로그인할 수 있어요.

## 바꾸고 싶을 때
- **캐릭터 추가·수정:** `public/cp.js` 맨 위 `UNITS` 목록. `"성 이름"` 형식으로 쓰면 성으로 만든 줄임말(히다스바)도 자동으로 잡혀요.
- **신고 기준(3건):** `worker.js`의 `REPORT_LIMIT`
- **채팅 보관 시간(24시간):** `worker.js`의 `DAY`
- **욕설 목록·연락처 차단 규칙:** `public/cp.js`의 `BANNED`, `CONTACT`
- **기본 방:** `schema.sql` 맨 아래 (이미 만든 DB에는 D1 Console에서 `INSERT`로 추가)

## 무료로 쓸 수 있는 범위 (Cloudflare Workers Free)
- 요청 하루 10만 건, 데이터베이스 500MB, 채팅방(Durable Object) 요청 하루 10만 건
- 한도를 넘으면 그날 자정(한국 시간 오전 9시)까지 오류가 나요. 사람이 많아지면 월 5달러 유료 플랜을 고려하세요.

## 운영 전에 꼭 챙길 것
- 로그인 때 구글 이메일을 저장하니 **개인정보 처리방침**과 **이용 규칙**(캡처 외부 공유 금지, 신고 기준 등)을 페이지로 만들어 두세요.
- 모든 대화가 공개되는 구조라서 랜덤채팅 고시 적용 대상에서 빠지는 거예요. 1:1 비공개 대화 기능은 넣지 마세요.
- 로그인은 본인인증이 아니라서 나이는 확인되지 않아요.
