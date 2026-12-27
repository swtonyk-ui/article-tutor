# Article Tutor — Cloudflare Workers 초경량 로그인 프록시 (DB 0개)

서버 DB 없이 **허용된 Google 계정**만 API 키 입력 없이 `article.euihak.com`을 쓸 수 있게 해주는 무저장(Stateless) 프록시입니다.

## 보안 설계
- **DB 0개 · 무저장**: 논문 본문·이미지·질문·응답은 저장하거나 로그에 남기지 않습니다.
- **Google ID 토큰(RS256) 암호 검증**: `https://www.googleapis.com/oauth2/v3/certs` 공개키로 서명·만료·`aud`·이메일 인증 여부를 매 요청마다 검증합니다.
- **미발표 원고 보호 (`PAID_ONLY_EMAILS`)**: 본인 이메일은 **항상 유료 키(`GEMINI_PAID_KEY`)만 사용**해 무료 티어(학습 경로)를 절대 거치지 않습니다.
- **지인 무료 우선 + 자동 전환 (`ALLOWED_EMAILS`)**: 허용된 지인은 **무료 키(`GEMINI_FREE_KEY`)로 먼저 호출**하고, 무료 한도(`429`)에 걸릴 때만 유료 키로 자동 전환합니다.
- **엄격한 Origin 제한**: `https://article.euihak.com` 외의 출처는 모두 `403` 차단합니다.
- **모델 화이트리스트 + 분당 속도 제한 + 12MB 크기 제한** 적용.

---

## 5분 배포 방법

### 1단계: Google OAuth 클라이언트 ID 만들기
1. [Google Cloud Console → 사용자 인증 정보](https://console.cloud.google.com/apis/credentials) 접속
2. **사용자 인증 정보 만들기 → OAuth 클라이언트 ID**
3. 애플리케이션 유형: **웹 애플리케이션**
4. **승인된 자바스크립트 원본**에 추가:
   - `https://article.euihak.com`
5. 생성된 **클라이언트 ID**(`xxxx.apps.googleusercontent.com`) 복사

### 2단계: Gemini API 키 2개 준비
1. [Google AI Studio](https://aistudio.google.com/apikey)에서:
   - **무료 키** (`GEMINI_FREE_KEY`): 결제 연결 안 된 프로젝트에서 발급 *(지인 1순위용, 0원)*
   - **유료 키** (`GEMINI_PAID_KEY`): 결제 연결된 프로젝트에서 발급 *(본인 미발표 원고 전용 + 지인 429 폴백용, 학습 미사용)*
2. 유료 프로젝트의 Google Cloud 결제 페이지에서 **월 예산 알림(예: 1~2만 원)**을 걸어두는 것을 권장합니다.

### 3단계: Cloudflare Workers 배포
```bash
cd worker
npx wrangler login
npx wrangler deploy
```
배포 후 나오는 주소(예: `https://article-tutor-proxy.<아이디>.workers.dev`)를 복사합니다.

### 4단계: 비밀 환경변수(Secret) 등록
```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GEMINI_PAID_KEY
npx wrangler secret put GEMINI_FREE_KEY
npx wrangler secret put PAID_ONLY_EMAILS    # 본인 이메일 (예: me@gmail.com)
npx wrangler secret put ALLOWED_EMAILS      # 지인 이메일들 (쉼표 구분, 예: a@gmail.com,b@gmail.com)
```
*(나중에 지인을 추가·삭제할 때도 `npx wrangler secret put ALLOWED_EMAILS`만 다시 실행하면 즉시 반영됩니다.)*

### 5단계: `index.html`에 연결
저장소 루트의 `index.html` 상단 두 줄에 배포 주소와 클라이언트 ID를 넣고 커밋합니다.
```js
const PROXY_URL = 'https://article-tutor-proxy.<아이디>.workers.dev';
const GOOGLE_CLIENT_ID = 'xxxx.apps.googleusercontent.com';
```

## 로컬 보안 테스트
```bash
node worker/test.mjs
```
