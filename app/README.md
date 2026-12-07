# 식재료 수첩 (app)

Node 24 + Express + SQLite(`node:sqlite`) + 바닐라 JS. PRD는 `../PRD.md`.

```
npm install
npm test            # 단위/통합 테스트 47개
npm start           # http://localhost:3000  (처음 실행 시 CSV 2037행 자동 적재)
```

## AI 설정 (선택)
`.env.example`을 `.env`로 복사해 `BAZE_API_KEY`, `BAZE_BASE_URL`, `BAZE_MODEL`을 채운다.
세 값이 모두 있어야 뭐해 먹지?/물어보기가 켜진다. 키는 서버에서만 사용하며 `.env`는 커밋하지 않는다.
Baze 사양(엔드포인트, 모델 ID)은 공식 문서로 확인해서 채울 것. 현재 코드는 OpenAI 호환 `POST {BASE_URL}/chat/completions`를 가정한다.

## 보관 상태 전환
`POST /api/foods/:id/storage` `{ to, confirmRefreeze? }`. 허용 전환은 `src/server.js`의 `TRANSITIONS`와 `public/app.js`의 `NEXT_STORAGE`에 같은 내용으로 있다(바꿀 때 둘 다 수정).

| 현재 → 요청 | 결과 |
|---|---|
| 냉장 → 냉동 | 허용 |
| 냉동 → 해동, 냉동 → 냉장 | 허용 (냉장 요청은 해동으로 처리) |
| 냉장 → 해동, 해동 → 냉장 | 400 |
| 해동 → 냉동 | `confirmRefreeze` 없으면 409 `{ needsConfirm: 'refreeze' }`, 있으면 허용(기한은 확인 필요) |
| 기록(`POST /api/foods`) 시 `storage: '해동'` | 400 |

## 구조
| 파일 | 역할 |
|---|---|
| `src/engine.js` | 기한 계산(순수 함수, LLM/DB 의존 없음) |
| `src/guard.js` | LLM 응답 후처리(단정 차단, 입력에 없는 날짜/기간 폐기) |
| `src/ai.js` | Baze 호출, 근거 없으면 LLM 호출 없이 고정 문구 |
| `src/db.js` | SQLite 스키마, `doc/소비기한_참고값/all_records.csv` 적재 |
| `src/server.js` | REST API + 정적 파일 |
| `data/thaw_rules.json` | 해동 규칙표(이름 기준, 출처·원문 조항 포함). 현재 4건: 수산물 원물(식품공전 해동 후 24시간), 육류 3건(미국 농무부 기준, 해외 표시) |
