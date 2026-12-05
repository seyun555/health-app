# 건강관리부

식단·운동·영양제를 기록하고, AI 코치가 칼로리 분석과 코칭을 해주는 개인용 웹앱입니다.

- `docs/` : 앱 화면. 깃허브 페이지로 올립니다.
- `worker/` : AI와 기록 저장을 맡는 서버. Cloudflare Workers로 올립니다.

API 키와 기록은 Cloudflare 서버에만 있고, 이 저장소에는 개인 정보가 들어가지 않습니다.

## 준비물 (한 번만)

1. **Anthropic Console 계정** — https://platform.claude.com 에서 가입하고 **Billing**에서 크레딧을 충전합니다. **API Keys**에서 키를 하나 만들어 복사해 둡니다. **Limits**에서 한 달 사용 한도를 정해 두면 요금이 예상보다 많이 나오지 않습니다.
2. **Cloudflare 계정** — https://dash.cloudflare.com 에서 무료로 가입합니다.
3. **GitHub 계정** — https://github.com 에서 가입합니다.

## 1. 서버 올리기 (Cloudflare)

터미널에서 아래 명령을 차례대로 실행합니다.

```bash
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create DATA
```

마지막 명령이 보여주는 `id = "..."` 값을 `worker/wrangler.toml`의 `REPLACE_WITH_KV_ID` 자리에 붙여넣습니다.

비밀 값 두 개를 넣습니다. 명령을 실행하면 값을 입력하라고 나옵니다.

```bash
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put APP_PASSWORD
```

- `ANTHROPIC_API_KEY` : Console에서 만든 키
- `APP_PASSWORD` : 앱에 들어갈 때 쓸 비밀번호. 다른 사람이 못 맞추게 길게 정합니다 (예: 단어 4개를 이은 것).

```bash
npx wrangler deploy
```

끝나면 `https://health-coach.<이름>.workers.dev` 같은 서버 주소가 나옵니다. 앱에서 이 주소를 씁니다.

## 2. 앱 화면 올리기 (GitHub Pages)

1. GitHub에서 새 저장소(예: `health-app`)를 만듭니다. 무료 계정의 깃허브 페이지는 **Public** 저장소에서만 됩니다.
2. 이 폴더를 그 저장소에 올립니다.
   ```bash
   git remote add origin https://github.com/<아이디>/health-app.git
   git push -u origin main
   ```
3. 저장소 **Settings → Pages**에서 Branch를 `main`, 폴더를 `/docs`로 정하고 Save를 누릅니다.
4. 1~2분 뒤 `https://<아이디>.github.io/health-app/` 에서 앱이 열립니다.

## 3. 서버를 내 앱에서만 쓰게 잠그기

`worker/wrangler.toml`의 `ALLOWED_ORIGIN`에 깃허브 페이지 주소를 넣고 다시 올립니다.

```toml
ALLOWED_ORIGIN = "https://<아이디>.github.io"
```

```bash
npx wrangler deploy
```

## 4. 앱 연결하고 기록 옮기기

1. 휴대폰 Safari에서 앱 주소를 엽니다.
2. **내 정보 → 서버 연결**에 서버 주소와 앱 비밀번호를 넣고 **연결**을 누릅니다.
3. 예전 claude.ai 앱에서 **내 정보 → 기록 내보내기 → 내보내기 코드 만들기 → 복사**를 누릅니다.
4. 새 앱의 **내 정보 → 기록 가져오기**에 붙여넣고 **가져오기**를 누릅니다.
5. Safari **공유 → 홈 화면에 추가**를 누르면 아이콘이 생깁니다. 홈 화면 앱은 Safari와 저장 공간이 따로라서, 처음 한 번은 서버 연결을 다시 해야 합니다.

PC 등 다른 기기에서도 서버 연결만 하면 같은 기록을 봅니다.

## 요금

- GitHub Pages, Cloudflare Workers와 KV는 이 정도 사용량이면 무료입니다.
- Claude API는 쓴 만큼 냅니다. 기본 모델은 `claude-opus-5-5`입니다.
  - 하루에 식사 4번(제품 검색 1번), 운동 1번, 피드백 1번, 추천 1번을 쓰면 한 달 약 1만 원입니다.
  - `worker/wrangler.toml`의 `MODEL`을 `"claude-sonnet-5-5"`로 바꾸고 다시 올리면 약 5,500원으로 줄어듭니다.
  - 제품 검색은 1,000번에 10달러(한 번에 약 14원)가 따로 붙습니다. 식사 분석 한 번에 최대 3번까지만 검색합니다.
- 정확한 사용량은 Console의 **Usage**에서 볼 수 있습니다.

## 내 컴퓨터에서 시험하기

```bash
cd worker
cp .dev.vars.example .dev.vars   # 키와 비밀번호를 채웁니다
npx wrangler dev --port 8787
```

다른 터미널에서 `python3 -m http.server 8080 --directory docs`를 실행하고 http://localhost:8080 을 연 다음, 서버 주소에 `http://127.0.0.1:8787`을 넣습니다.
