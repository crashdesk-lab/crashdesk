# CrashDesk 배포 체크리스트

> **합성 시나리오 통과 기록일 뿐이며 실제 운영 무사고·금전 손실 면책을 보증하지 않음(AS-IS)**
>
> CrashDesk는 현 상태 그대로 제공됩니다. 실제 손실에 대한 면책이나 보상을 약속하지 않습니다. 결과를 공유할 때도 이 문구를 함께 적어 주세요.

- **파트 A**는 지금 하는 1주일 무료 파일럿 배포입니다. 결제도 정산도 없습니다.
- **파트 B**는 파일럿이 끝난 뒤의 유료 전환입니다. 파일럿 기간에는 실행하지 마세요.

모든 명령은 `wrangler.toml`이 있는 폴더에서 실행합니다.

---

# 파트 A. 1주일 무료 파일럿

## 1. 배포 전 확인
- [ ] `node --test tests/test_all.mjs` → `fail 0`이 나와야 합니다.
- [ ] `node cli/crashdesk.mjs demo` → `Total 0/5 -$385 5/5 $0`과 AS-IS 고지가 나와야 합니다.
- [ ] `wrangler.toml`의 `POLAR_STARTER_URL`, `POLAR_PRO_URL`이 빈 문자열인지 확인합니다.
- [ ] Cloudflare 대시보드의 Worker 변수에 `POLAR_CHECKOUT_URL`이 없는지 확인합니다. 이 값이 있으면 구매 버튼이 켜집니다.
- [ ] `npx wrangler deploy --dry-run` → 오류 없이 끝나고 바인딩에 `RUNS`, `RATE_LIMITER`, `METRICS`, `ASSETS`가 보여야 합니다.

## 2. Cloudflare 배포
- [ ] `npx wrangler login` → 브라우저에서 승인합니다(처음 한 번).
- [ ] `npx wrangler deploy` → 출력된 `https://crashdesk-pilot.<계정>.workers.dev` 주소를 적어 둡니다.

## 3. 요청 제한과 비용 통제

| 층 | 위치 | 한도 | 역할 |
|---|---|---|---|
| 1 | Cloudflare WAF | 아래에서 직접 설정 | Worker 실행 전에 차단합니다. 페이지까지 포함합니다. |
| 2 | `RATE_LIMITER`(Durable Object `RateBucket`) | IP당 60초에 API 60회, 배지 120회 | 인스턴스가 달라도 합산합니다. 호출에 실패하면 API와 배지 요청을 503으로 차단합니다. |
| 3 | Worker 메모리 | 위와 같음 | 2층보다 먼저 인스턴스별로 제한합니다. 2층 바인딩이 없는 로컬·개발 환경에서는 이 층만 적용됩니다. |

2층과 3층의 429는 Worker가 실행된 뒤에 나가므로 호출 비용을 막지 못합니다. 정적 페이지에는 2층과 3층이 적용되지 않습니다. 그래서 1층이 필요합니다.

### WAF Rate Limiting 규칙
WAF 규칙은 내 도메인(zone)에만 걸 수 있고 `workers.dev` 주소에는 걸 수 없습니다.

- [ ] Cloudflare에 등록한 도메인을 연결합니다. `wrangler.toml`의 `compatibility_date` 아래에 추가하고 다시 배포합니다.
  ```toml
  workers_dev = false   # WAF를 우회하는 workers.dev 주소를 닫습니다
  preview_urls = false
  routes = [{ pattern = "crashdesk.example.com", custom_domain = true }]
  ```
- [ ] 대시보드에서 도메인을 고르고 **Security → WAF → Rate limiting rules → Create rule**로 이동합니다. 메뉴 이름은 바뀔 수 있습니다.
- [ ] 규칙을 다음과 같이 만듭니다.
  - 식: `(http.host eq "crashdesk.example.com")`
  - 집계 기준: IP
  - 동작: Block
  - 한도: 60초를 고를 수 있는 요금제는 **60초에 120회**, 10초만 되는 요금제는 **10초에 20회**

도메인 없이 `workers.dev`로 배포하면 1층이 없습니다. 이때는 아래 요금 상한을 반드시 확인하세요.

### 요금 상한
- [ ] 파일럿은 Workers **Free** 플랜으로 시작하기를 권장합니다. 무료 한도를 넘으면 요금이 붙는 대신 요청이 실패합니다.
- [ ] 유료 플랜이라면 대시보드의 Notifications에서 사용량·결제 알림을 켭니다. 알림은 사용을 차단하지 않습니다.

## 4. 배포 후 확인
- [ ] 첫 화면의 버튼 3개를 눌러 "라이브 API"(영문은 `live API`) 표시와 AS-IS 고지를 확인합니다.
- [ ] `node cli/crashdesk.mjs run --scenario S01_missing_receipt --mode guarded --base-url <주소>` → `PASS`를 확인합니다.
- [ ] `<주소>/api/health` → `"checkout":{"starter":null,"pro":null}`인지 확인합니다.
- [ ] `<주소>/api/stats` → `totals`와 `today`가 나오고 `metrics_available`이 없어야 합니다. `"metrics_available":false`가 보이면 `METRICS` 바인딩이 동작하지 않는 것입니다.
- [ ] 1분 쉬었다가 아래 명령을 실행합니다. 60초 안에 끝났다면 200이 60번, 429가 5번 나와야 합니다. WAF의 10초 한도가 먼저 걸리면 429가 더 많습니다.
  ```sh
  for i in $(seq 65); do curl -s -o /dev/null -w '%{http_code}\n' <주소>/api/health; done | sort | uniq -c
  ```

## 5. 파일럿 운영 원칙
- 출품 화면은 유효성 검사 전용입니다. JSON을 저장하거나 접수하지 않으며 80% 정산도 열지 않았습니다.
- 출품 검사는 이메일·전화·카드번호 패턴을 차단하고, 목록에 있는 유명 브랜드에는 경고합니다. 이름과 주소, 목록에 없는 회사명은 걸러내지 못합니다.
- 구매 버튼 대신 "곧 판매 시작" 안내가 나오는 것이 정상입니다.
- 중단하려면 `npx wrangler delete`를 실행합니다.

---

# 파트 B. 파일럿 종료 후: 유료 결제(Polar) 연동

파일럿 결과를 검토하고 유료 전환을 결정한 뒤에만 진행합니다.

## 6. 시작 조건
- [ ] 구매한 판수를 지급하고 차감하는 방법을 정합니다. 현재 코드에는 이 기능이 없어 Polar 주문 알림을 보고 직접 처리해야 합니다.
- [ ] 출품물 접수와 80% 정산 절차, 이용약관, 환불 정책을 정합니다. 접수와 정산도 현재 코드에 없습니다.
- [ ] 화면의 파일럿 안내(검사 전용, 정산 미오픈)를 실제 운영 방식에 맞게 고칩니다. AS-IS 고지는 유지합니다.

## 7. Polar 결제 링크 연결
- [ ] Polar에서 상품 2개를 만듭니다: Starter $5(20판), Pro $25(100판).
- [ ] 상품마다 Checkout Link를 만들어 `https://`로 시작하는 주소를 복사합니다.
- [ ] `wrangler.toml`의 `POLAR_STARTER_URL`, `POLAR_PRO_URL`에 붙여 넣고 다시 배포합니다.
- [ ] 가격표의 구매 버튼이 Polar 결제창으로 이어지는지 확인합니다.
- Polar API 키 같은 비밀값은 필요 없습니다. `wrangler.toml`에 넣지 마세요.
