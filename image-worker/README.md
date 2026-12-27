# Article Tutor 무료 이미지 검색 · 무료 Gemini / Cloudflare AI Worker

**0원 · DB 0개**로 `article.euihak.com`에서 아래 두 가지를 함께 처리하는 초경량 Cloudflare Worker입니다.
1. **의학 이미지 검색 (`GET /search`, `GET /img`)**: DuckDuckGo(Radiopaedia·ResearchGate·AJR·RSNA 등) + PubMed Central 오픈액세스 피겨 + Wikipedia/Commons 3중 검색 및 CORS 중계.
2. **무료 AI 체험 (`POST /ai`, 토큰 절약 상한 내장)**:
   - **Gemini 무료 티어 우선**: `npx wrangler secret put GEMINI_API_KEY`로 무료 Google AI Studio 키를 숨겨 두면 방문자가 API 키 없이 샘플 논문·질문 체험 가능 (`maxOutputTokens: 1200`, `24KB` 프롬프트 상한).
   - **Cloudflare Workers AI 백업**: 별도 키 없이도 `[ai] binding = "AI"`로 하루 **10,000 Neurons 무료** (Zero Data Retention, `Qwen 3.8 27B` / `Llama 3.3 70B`).

## 보안 설계
- **허용 도메인 잠금**: `https://article.euihak.com` 요청만 허용 (`403` 차단).
- **데이터 저장 없음**: DB·KV·쿠키 없음.
- **SSRF 차단**: `/img` 중계는 공개 `https://` 이미지(`jpeg/png/webp/gif`, 5MB 이하)만 허용하며 내부 IP·리다이렉트 우회를 차단합니다.
- **속도 제한**: IP당 분당 60회 제한 + 이미지 검색 1시간 무료 엣지 캐시.

## 배포 방법 (Cloudflare 무료 계정)

```bash
cd image-worker
npx wrangler login
npx wrangler deploy
# (선택) 무료 Gemini 티어 체험용 키 연결:
npx wrangler secret put GEMINI_API_KEY
```

배포 후 출력되는 주소(예: `https://article-tutor-images.<계정>.workers.dev`)를 `article.euihak.com`의 **설정 → AI 모델 · 연결 → 무료 확장 → 무료 Cloudflare Worker 주소**에 입력하거나 `index.html`의 `IMAGE_PROXY_URL`에 넣으면 즉시 작동합니다.

## 테스트 실행

```bash
node image-worker/test.mjs
```
