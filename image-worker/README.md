# Article Tutor 무료 의학 이미지 검색 Worker

**0원 · DB 0개 · API 키 0개**로 `article.euihak.com`에서 영상의학·의학 참고 사진(Radiology Assistant, AJR, RSNA, ResearchGate, Radiopaedia, PubMed Central, Wikipedia 등)을 바로 띄우기 위한 초경량 Cloudflare Worker입니다.

## 보안 설계
- **허용 도메인 잠금**: `https://article.euihak.com` 요청만 허용 (`403` 차단).
- **데이터 저장 없음**: DB·KV·쿠키 없음. 논문 본문이나 환자 정보는 전송되지 않고 짧은 영어 의학 검색어(최대 120자)만 중계합니다.
- **SSRF 차단**: `/img` CORS 중계는 공개 `https://` 이미지(`jpeg/png/webp/gif`, 5MB 이하)만 허용하며 내부 IP·리다이렉트 우회를 차단합니다.
- **속도 제한**: IP당 분당 60회 제한 + Cloudflare 무료 엣지 캐시(1시간).

## 2단계 배포 방법 (Cloudflare 무료 계정, 하루 10만 건 무료)

```bash
cd image-worker
npx wrangler login
npx wrangler deploy
```

배포가 끝나면 출력되는 주소(예: `https://article-tutor-images.<계정>.workers.dev`)를 `index.html` 상단의 `IMAGE_PROXY_URL`에 넣거나, `article.euihak.com` 연결을 요청하시면 됩니다.

## 테스트 실행

```bash
node image-worker/test.mjs
```
