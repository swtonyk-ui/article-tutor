# Article Tutor

논문 PDF를 넣으면 원문, 해석, 해설을 함께 보여 주고, 모르는 말은 드래그로, 그림은 "설명" 단추로 물어볼 수 있는 한국어 논문 튜터입니다. 음성 대화도 됩니다.

- 아이폰, 갤럭시, 윈도우, 맥의 브라우저에서 열면 됩니다(Safari, Chrome, Edge).
- 처음에 설정에서 Gemini API 키를 넣습니다(https://aistudio.google.com/apikey). 키와 논문은 그 기기의 브라우저 안에만 저장되고 Google(Gemini)과 PubMed에만 연결합니다.
- 공용 컴퓨터에서는 키를 넣지 마세요.
- 기본 모델은 Gemini Flash(`gemini-flash-latest`, 한도에 걸리면 `gemini-flash-lite-latest`)라서 무료 등급 키로 쓸 수 있습니다. 설정의 "Gemini 모델"에서 기존 모델(Flash-Lite, Flash, Hydrogen)이나 직접 입력한 모델로 바꿀 수 있습니다. 무료 등급은 입력 내용이 Google 제품 개선에 쓰일 수 있습니다.
- 글 질문마다 논문 전체를 보내지 않고 쪽별 요약과 관련된 쪽(지금 보는 쪽, 질문에 나온 그림·표·쪽·단락, 용어가 많이 나오는 쪽)만 보냅니다. 설정에서 "글 질문마다 논문 전체 보내기"를 켜면 예전처럼 전부 보냅니다.

PDF 읽기에 [pdf.js](https://github.com/mozilla/pdf.js)(Apache-2.0, `pdfjs/LICENSE`)를 씁니다.
