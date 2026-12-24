# 제이원아이티 업무지원 (PMS)

사내 업무지원 포털. Express 5 + EJS + MySQL(mysql2) 기반이며, AdminLTE 4 테마를 사용합니다.

## 스택

| 구분 | 내용 |
|---|---|
| 런타임 | Node.js / Express 5.1 |
| 뷰 | EJS 3.1 + AdminLTE 4.0.0-beta1 (CDN) |
| DB | MySQL (mysql2/promise pool, `config/db.js`) |
| 인증 | express-session + bcryptjs, `middleware/auth.js` (`isAuthenticated`, `isAdmin`) |
| 파일 | multer 2.x |
| 기타 | SweetAlert2, DataTables, jsTree, xlsx |

## 실행

```bash
npm install
# config/db.js 에 DB 접속 정보 설정 (gitignore 대상)
node app.js          # 또는 pm2 start ecosystem.config.cjs
```

로그인: `POST /login` (`email`, `password`)

---

## 신규 모듈: 인사평가 (`/eval`)

### 개요
연도별 인사평가를 **본인평가 → 팀장평가 → 본부장평가 → 대표이사평가** 순으로 진행하고,
마지막 단계 제출 시 점수와 등급이 확정됩니다.

### 권한 구조
기존 `tb_user.role`(admin/user)은 건드리지 않고, 평가 역할은 `tb_eval_roles`에 별도 저장합니다.

| 평가 역할 | 코드 | 평가 범위 |
|---|---|---|
| 팀장 | `team_leader` | 팀원 |
| 본부장 | `division_head` | 팀장까지 |
| 대표이사 | `ceo` | 전 직원 |

평가서는 **퇴사자(`is_resigned=1`)와 대표이사(`eval_role='ceo'`)를 제외한 전 직원**에 대해 생성됩니다.
부서(예: 기술본부)나 시스템 관리자(`role='admin'`) 여부로 제외되지 않습니다.

### 단계 체인 (`tb_eval_sheets.stages`)

| 직책 레벨 | 체인 |
|---|---|
| 1 팀원 | `self, leader, division, ceo` |
| 2 팀장 | `self, division, ceo` |
| 3 본부장 | `self, ceo` |
| 4 대표이사 | `self` |

체인에 실제 담당자 ID가 없으면 해당 단계는 자동 생략됩니다.
각 단계는 앞 단계가 완료되어야 제출할 수 있고, 담당자 본인만 제출할 수 있습니다(403).

### 평가 항목
관리자가 **정량(quant) / 정성(qual)** 구분으로 등록하며 입력은 textarea 형식입니다.
"예시 항목 채우기" 로 아래 4개가 기본 생성됩니다.

1. ① 해당 연도 주요 업무 및 성과 (정성, 가중치 2)
2. ② 업무 수행 과정의 어려움 및 개선 의견 (정성, 가중치 1)
3. ③ 차년도 업무 목표 및 역량 개발 계획 (정성, 가중치 1)
4. 정량 목표 달성률 (정량, 가중치 3)

점수 계산: `Σ(점수 × 가중치) / Σ(최대점수 × 가중치) × 100` (소수 2자리)

### 항목 유형 + 소속별 매핑
평가 대상자의 **소속(부서)** / **직책(평가 레벨)** 에 따라 다른 평가 항목을 적용할 수 있습니다.

- **항목 유형** (`tb_eval_item_groups`) — 관리자가 `기술부서`, `사업부서`, `임원용` 등 자유롭게 생성
- **항목 → 유형**: 평가 항목 등록/수정 시 `항목 유형` 을 선택 (비우면 **공통 항목**, 모든 대상자에게 적용)
- **소속·직책별 매핑** (`tb_eval_group_maps`)
  - `map_type='department'` + `target_id=부서 id` (tb_dept)
  - `map_type='level'` + `target_id=평가 레벨 1(팀원)·2(팀장)·3(본부장)·4(대표이사)`
  - `map_type='user'` + `target_id=user_id` — **인원별 수동 매핑** (관리 화면에서 사용자 목록에서 선택)
- **우선순위**: 개인(user) → 직책(level) → 소속(department)
- **적용 규칙**: 선택된 유형의 항목 + 공통(`group_id IS NULL`) 항목.
  매핑이 하나도 없거나 대상자에게 매핑이 없으면 기존처럼 **전체 항목**을 적용합니다.
- 평가서 작성(`/eval/sheet/:id`), 결과 리포트(`/eval/result/:id`), 제출 검증·집계(`submitStage`) 모두
  같은 `resolveItemsForSheet()` 로직을 사용합니다.

### 인원별 수동 매핑 + 엑셀 업로드
**인원별 매핑** — `/eval` 관리 탭의 『인원별 항목 유형 매핑』 카드에서 사용자별로 적용할 항목 유형을 지정합니다.
이름·부서 검색으로 대상을 찾을 수 있고, 우선순위는 **개인 → 직책(레벨) → 소속(부서)** 입니다.
(공통 항목 `group_id IS NULL` 은 항상 포함)

**엑셀 템플릿/업로드** — 『평가 항목』 카드의 `템플릿 다운로드` / `엑셀 업로드` 버튼.

- 템플릿 헤더: `유형 | 구분 | 항목명 | 안내문 | 예시 | 배점 | 가중치 | 필수 | 순서 | 사용`
- `유형` 이 비어 있으면 **공통 항목**으로 등록, 존재하지 않는 유형명이면 **자동으로 새 유형 생성**
- 헤더 행은 별칭(`항목명`, `유형`, `배점` 등)을 인식해 상위 10행 안에서 자동 탐지 (컬럼 순서 무관)
- 같은 유형 + 같은 항목명이 이미 있으면 **갱신(UPDATE)**, 없으면 **추가(INSERT)** — 재업로드해도 중복되지 않음
- `필수`/`사용` 은 `Y/N`, `1/0`, `예/아니오`, `사용/미사용` 모두 허용, 기본값은 필수=Y·사용=Y
- `구분` 은 `quant`(또는 이름에 '정량')이면 정량, 그 외는 정성

### 등급
`tb_eval_grades` 의 구간(min_score ~ max_score)으로 자동 판정. 기본값:

| 등급 | 명칭 | 구간 |
|---|---|---|
| S | 탁월 | 90 ~ 100 |
| A | 우수 | 80 ~ 89.99 |
| B | 양호 | 70 ~ 79.99 |
| C | 보통 | 60 ~ 69.99 |
| D | 미흡 | 0 ~ 59.99 |

관리자는 결과 화면에서 등급을 수동 조정(`grade_override`)할 수 있습니다.

### 화면 / API

| 경로 | 설명 |
|---|---|
| `GET /eval` | 메인 (내 평가 / 평가 대상 / 전체 현황 / 기간·항목 관리 탭) |
| `GET /eval?period_id=&tab=` | 연도(기간) 전환 + 보던 탭 유지 (탭: mine/pending/all/admin) |
| `GET /eval/sheet/:id` | 평가서 작성·조회 |
| `GET /eval/result/:id` | 결과 리포트 (인쇄 지원) |
| `POST /eval/api/sheets/:id/save` | 답변 임시 저장 |
| `POST /eval/api/sheets/:id/submit` | 단계 제출 |
| `POST /eval/api/sheets/:id/grade` | 등급 수동 지정 (admin) |
| `POST /eval/api/sheets/:id/reopen` | 확정 취소 (admin) |
| `DELETE /eval/api/sheets/:id` | 평가서 삭제 (admin) — 답변도 함께 삭제, 재생성 가능 |
| `POST /eval/api/sheets/generate` | 평가서 일괄 생성 (admin) — 재직자 전체(퇴사자·대표이사 제외), 기존 평가서는 건너뜀 |
| `POST /eval/api/sheets/generate-single` | 평가서 개별 생성 (admin) — `{ period_id, user_id }`, 이미 있으면 409 |
| `GET /eval/api/sheets/:id/chain` | 평가서 결재선 조회 (admin) — 현재 단계/평가자 + 사용자 목록 |
| `PUT /eval/api/sheets/:id/chain` | 결재선 변경 (admin) — `{ stages: [...], leader_id, division_id, ceo_id }` |
| `POST /eval/api/sheets/reapply-org` | 조직도(`tb_dept.parent_id`) 기준 결재선 일괄 재계산 (admin) — `{ period_id }`, 제출 전 평가서만 |
| `GET/POST/PUT/DELETE /eval/api/periods[/:id]` | 평가 기간 CRUD |
| `GET/POST/PUT/DELETE /eval/api/items[/:id]` | 평가 항목 CRUD |
| `POST /eval/api/items/defaults` | 예시 항목 일괄 생성 |
| `GET /eval/api/items/template?period_id=` | 평가 항목 엑셀 템플릿 다운로드 (.xlsx) |
| `POST /eval/api/items/upload` | 평가 항목 엑셀 업로드 (multipart `file`, `period_id`) → 유형 자동 생성 + 항목 자동 등록/갱신 |
| `GET/POST/PUT/DELETE /eval/api/groups[/:id]` | 평가 항목 유형 CRUD (admin) |
| `GET /eval/api/maps?period_id=` | 소속·직책·개인별 유형 매핑 조회 |
| `POST /eval/api/maps` | 매핑 저장/해제 (단건, `group_id=0` 이면 해제) |
| `POST /eval/api/maps/bulk` | 매핑 일괄 저장 |
| `GET /eval/api/departments` | 부서 목록 (매핑 UI용) |
| `GET/POST/DELETE /eval/api/roles[/:id]` | 평가 역할 CRUD — **평가 기간(연도)별** (`?period_id=`) |
| `GET /eval/api/grades`, `PUT /eval/api/grades/:id` | 등급 기준 |
| `GET /eval/api/users` | 사용자 목록 (평가 레벨 `eval_level` 포함) — `?period_id=` 지정 시 해당 기간의 역할 기준 레벨 |

### 데이터 모델 (8개 테이블)

| 테이블 | 용도 |
|---|---|
| `tb_eval_periods` | 평가 기간(연도), 단계별 마감일, `is_current` |
| `tb_eval_items` | 평가 항목 (period별, 정량/정성, 가중치, textarea) |
| `tb_eval_roles` | 평가 역할 — **기간별** (`period_id`, user_id, eval_role UNIQUE) |
| `tb_eval_sheets` | 평가서 (period + evaluatee UNIQUE), 단계별 총점/제출시각, 최종 등급 |
| `tb_eval_answers` | 항목별 답변·점수 (sheet + item + stage UNIQUE) |
| `tb_eval_grades` | 등급 구간 기준 |
| `tb_eval_item_groups` | 평가 항목 유형 (기술부서/사업부서/임원용 등) |
| `tb_eval_group_maps` | 소속(부서)·직책(레벨)·개인 → 유형 매핑 |
| `tb_eval_items.group_id` | 항목이 속한 유형 (NULL = 공통 항목) |

### 평가 기간(연도)별 기준 분리 (K-9)
평가 기간(예: 2025 / 2026)마다 **모든 기준이 기간 단위로 분리**됩니다.

| 기준 | 기간 스코프 | 비고 |
|---|---|---|
| 평가 항목 `tb_eval_items` | `period_id` | 기간별 항목 세트 |
| 항목 유형 `tb_eval_item_groups` | `period_id` | 기간별 유형 |
| 소속/직책/개인 매핑 `tb_eval_group_maps` | `period_id` | 기간별 매핑 |
| 등급표 `tb_eval_grades` | `period_id` | 기간별 등급 구간 |
| 평가 역할 `tb_eval_roles` | `period_id` (K-9 신규) | 기간별 팀장/본부장/대표 |
| 평가서 `tb_eval_sheets` | `period_id` | 기간별 평가서 |

- `/eval?period_id=` 로 기간을 전환하면 `getActor(userId, periodId)` 가 해당 기간의 역할만 읽고, 일괄/개별 평가서 생성·평가 레벨·평가자 배정 모두 그 기간 역할만 사용합니다.
- 해당 기간에 역할이 하나도 없으면 **`period_id IS NULL` (기간 미지정 레거시 역할)만** 폴백합니다. 다른 연도의 역할을 끌어오지 않으므로 25년/26년 기준이 섞이지 않습니다.
- **기간 선택 · 화면 재로딩**
  - 상단 기간 select (`#ev-period`) 를 바꾸면 `/eval?period_id=<id>&tab=<현재탭>` 으로 이동해 화면 전체가 그 기간 기준으로 다시 로딩됩니다.
  - [기간 · 항목 관리] 탭의 기간 목록에서 행을 선택 표시(`선택됨`)하고, 행 버튼으로 **이 기간으로 전환**(`data-pact="use"`) / **현재 기간으로 지정**(`data-pact="current"`) 을 할 수 있습니다.
  - 기간 추가(저장) 직후에는 새 기간으로 자동 전환(`?period_id=<new>&tab=admin`) 하고, 보고 있던 기간을 삭제하면 기본(현재) 기간으로 이동합니다.
- 관리자 UI의 [평가 역할] 카드 우측에 "선택한 기간(연도) 기준" 표기, 역할 지정 모달에는 현재 선택된 연도가 표시되며 역할 지정 시 현재 기간 id 를 함께 전송합니다.
- 관리자 [전체 현황] 탭 카드 우측의 **개별 평가서 생성** 버튼 → 대상자 1명 선택 모달 → `POST /eval/api/sheets/generate-single`. 기존 일괄 생성(`평가서 일괄 생성` / `기간·항목 관리` 탭)은 유지됩니다.
- 오류 응답: 이미 평가서 존재 → 409 (`sheetId` 반환), 대표이사 → 400, 퇴사자/미존재 → 404, 비관리자 → 403.

### 조직도 기반 결재선 + 관리자 결재선 조정 (K-10)
- **자동 배정이 조직도(`tb_dept.parent_id`) 계층을 따릅니다.** 대상자의 부서에서 위로 올라가며 가장 가까운 팀장 → 본부장 → 대표를 찾습니다. 다른 본부의 본부장을 끌어오던 전역 폴백(`divisionAny`)은 제거했습니다.
  - 예) 사업부서 팀원: 사업부서(또는 그 상위)에 팀장이 있으면 `본인 → 팀장 → 대표`, 없으면 `본인 → 대표`. 기술본부 본부장이 끼어들지 않습니다.
  - 같은 사람이 두 단계에 걸리면 뒤 단계는 자동 제외(중복 배정 방지), 대상자 본인은 평가자가 될 수 없습니다.
  - `tb_dept.parent_id` 컬럼이 없는 DB(구버전)에서는 자기 부서 1단계 기준으로만 동작합니다.
- **관리자 수동 조정** — [전체 현황] 탭의 각 행에 있는 <i class="fa-solid fa-sitemap"></i> 버튼 → 결재선 모달에서 단계 구성(팀장/본부장/대표 체크)과 평가자를 직접 변경 → `PUT /eval/api/sheets/:id/chain`.
  - 규칙: 평가자가 없는 단계는 결재선에서 자동 제외, 지정된 단계에는 평가자 필수(400), 재직자만 지정 가능, 본인/중복 배정 불가.
  - **이미 제출된 단계는 제외하거나 평가자를 바꿀 수 없습니다(409).** 결과 화면의 "확정 취소" 후 조정하세요.
- **조직도 기준 일괄 재계산** — [전체 현황] 카드 우측의 **조직도 기준 결재선 재계산** 버튼(`POST /eval/api/sheets/reapply-org`, `{ period_id }`). 제출된 단계가 없는 평가서만 재계산하며, 진행 중/확정된 평가서는 건드리지 않습니다.
- 단계 칩(`_steps.ejs`)의 툴팁에 평가자 이름이 표시됩니다(예: `팀장평가 · 김팀장 (제출완료)`).
- 스키마 변경 없음 — 서버 재시작만으로 반영됩니다.

### 결과 표시 정리 + 평가 대상 목록 정확화 (K-11)
- **서술형 답변 공백 정리** — textarea 입력 시 줄 앞 들여쓰기/탭/연속 공백이 DB에 그대로 저장되어 결과·열람 화면이 들쭉날쭉 보이던 문제를 수정했습니다.
  - `utils/evalText.js` 의 `cleanEvalText()` 로 **표시 직전에만** 줄 앞뒤 공백 제거 + 연속 공백 1칸 + 빈 줄 정리를 수행합니다(저장 원문 불변, textarea 재편집 시 원문 유지).
  - 결과 화면(`/eval/result/:id`)의 답변·코멘트, 평가서 열람(`/eval/sheet/:id`)의 읽기 전용/이전 단계 참고 블록에 적용.
  - `.er-quote` 에 `line-height:1.65`, `word-break:break-word`, `text-align:left` 보강.
  - **평가서 읽기 전용 영역은 입력창과 동일한 `disabled` textarea 로 표시**합니다(점수는 textarea 밖 `점수:` 행에 표시). `white-space:pre-wrap` 박스 안에 템플릿 줄바꿈/들여쓰기가 렌더링되어 어긋나 보이던 문제를 구조적으로 제거했습니다.
  - 단계 요약 카드는 단계 수가 적어도 균등 폭으로 정렬되도록 flex 기반(`.er-stage-row/.er-stage-cell`)으로 변경(빈 칸 방지).
- **평가 대상(pending) 목록 정확화** — 평가자 역할만 있고 내 단계가 아닌 인원이 섞여 보이던 문제를 수정했습니다.
  - 내가 담당하는 단계가 실제 `stages` 결재선에 존재하는 평가서만 표시합니다(단계가 빠진 평가서 제외).
  - 조직도 기준 자동 배정 평가서는 **내 조직 계보 범위**의 대상자만 표시합니다(전사 공통 폴백으로 잘못 배정된 타 조직 인원 제외). 대표이사 단계는 전 직원이 범위.
  - 관리자가 결재선 모달에서 수동 조정한 평가서는 `tb_eval_sheets.chain_manual=1` 로 표시되어 조직 범위 판별을 건너뜁니다(수동 조정 유지). `reapply-org` 재계산 시 `chain_manual` 은 0으로 초기화됩니다.
  - 평가 대상 목록에도 팀장/본부장/대표 이름을 조인해 단계 칩 툴팁에 평가자 이름이 표시됩니다.
  - **지금 내 차례인 건만 '평가 대상'으로 올리고, 이전 단계가 진행 중인 건은 '이전 단계 진행 중' 별도 영역으로 분리**합니다.** 내 단계라도 앞 단계(본인·팀장 등)가 제출 완료돼야 `myStage`(=평가 가능)로 판정합니다. 대기 건에는 `waitingStage` 가 붙고 보기 링크만 제공합니다.
  - 대기 영역은 건수가 있을 때만 표시되며, 탭 배지/요약 숫자는 '지금 평가 가능한 건'만 셉니다.
  - **스키마 변경 있음**: `tb_eval_sheets.chain_manual TINYINT(1) NOT NULL DEFAULT 0` — 서버 시작 시 `ensureEvalSchema()` 가 자동 추가(또는 `node utils/evalSchema.js` 실행).

### 운영 반영 (필수)
프로덕션 DB에 아래 DDL을 먼저 적용해야 합니다. (K-6 인원별 매핑·엑셀 기능은 **스키마 변경 없음** — 서버 재시작만으로 반영)

```bash
mysql -u <user> -p <db> < create_eval_tables.sql
```

**K-9 (기간별 평가 기준 분리): `tb_eval_roles.period_id` 스키마 변경 있음.**

> ⚠️ `Duplicate column name 'period_id' (1060)` 오류가 났다면 **이미 적용된 상태**입니다.
> 앱이 부팅할 때 `utils/evalSchema.js` 가 자동으로 마이그레이션하므로, 수동 `ALTER` 는 중복 오류만 발생시킵니다.

멱등(idempotent) 마이그레이션 스크립트를 제공합니다. 여러 번 실행해도 안전합니다.

```bash
mysql -u <user> -p <db> < migrate_eval_roles_period.sql
# 또는
node utils/evalSchema.js      # → 서버 재시작
```

스크립트가 하는 일: `period_id` 컬럼 추가(SKIP 가능) → 기존 역할을 최신(현재) 기간으로 백필 → 유니크 키 `uk_eval_role_user(user_id, eval_role)` 를 `(period_id, user_id, eval_role)` 로 교체 → `idx_eval_roles_period` 추가 → 결과 컬럼/인덱스 조회.

확인:
```sql
SHOW COLUMNS FROM tb_eval_roles LIKE 'period_id';
SHOW INDEX FROM tb_eval_roles;   -- uk_eval_role_user 가 period_id,user_id,eval_role 3컬럼인지
```

적용 후 서버를 재시작하면 `/eval` 메뉴가 사이드바에 표시됩니다.

---

## 신규 모듈: 기능설명 (`/feature`)

업로드한 HTML 문서를 분류 트리(jsTree)로 관리하고, 샌드박스 iframe으로 바로 볼 수 있습니다.

| 경로 | 설명 |
|---|---|
| `GET /feature` | 분류 트리 + 문서 목록 |
| `GET /feature/view/:id` | 바로 보기 (sandbox iframe) |
| `GET /feature/edit/:id` | 편집 화면 (HTML 소스 모드 / 리치텍스트 모드 전환 + 라이브 프리뷰) |
| `GET /feature/edit/:id?mode=rich` | 리치텍스트 모드로 바로 진입 |
| `GET /feature/raw/:id` | 원본 HTML (CSP `sandbox`) |
| `POST /feature/api/upload-image` | 리치텍스트 편집기 이미지 업로드 (`uploads/feature/`, 최대 10MB) |

### 리치텍스트 편집 (K-12)
- 편집 툴바의 **HTML 소스 / 리치텍스트** 토글로 같은 문서를 코드로도, 리치텍스트(서식 편집)로도 수정할 수 있습니다.
- **리치텍스트 모드는 문서를 편집용 iframe(`sandbox="allow-same-origin"`, `srcdoc`)에 그대로 띄우고 `designMode="on"` 으로 직접 편집합니다.**
  (CKEditor 5 같은 별도 에디터에 본문을 옮겨 담지 않으므로, `<head>` 의 CSS·외부 스타일시트·클래스·인라인 스타일·태그 구조가 그대로 보존됨)
- 서식 툴바: 굵게/기울임/밑줄/취소선, H2·H3·본문·인용, 불릿·번호 목록, 링크/링크 해제, 이미지, 서식 지우기, 실행 취소/다시 실행 (`document.execCommand` 기반)
- 저장 형식은 기존과 동일하게 `tb_feature_docs.html_content` 하나입니다(스키마 변경 없음).
  편집 후에는 iframe 본문(`body.innerHTML`)만 원래의 `<head>`/골격에 다시 끼워 넣어 저장합니다.
  `<body>` 가 없는 조각만 있는 문서는 표준 HTML 골격을 만들어 감쌉니다.
- 리치텍스트에서 이미지를 넣으면 `/feature/api/upload-image` 로 업로드되어 본문에 `/uploads/feature/...` 상대경로가 저장됩니다.
- 편집 중 iframe 문서 안의 스크립트는 실행되지 않으며(스크립트가 필요하면 HTML 소스 모드에서 편집), 문서를 다시 열 때 `<script>` 내용 자체는 원본 그대로 유지됩니다.
- `바로 보기` 화면에서 **리치텍스트 수정**(`?mode=rich`) / **소스 수정** 버튼으로 각 모드에 바로 진입할 수 있습니다.

### 샌드박스 문서 렌더링 보정 (K-12d)
업로드 문서가 `cdn.tailwindcss.com`, Chart.js 등 **런타임에 스타일/차트를 만드는 스크립트**를 쓰는 경우를 위한 보정입니다.

- **저장소 가드 주입** (`utils/featureSandbox.js` → `injectStorageShim`)
  - `바로 보기`의 `/feature/raw/:id` 는 CSP `sandbox allow-scripts ...`(same-origin 없음) 로 격리되어 `window.localStorage/sessionStorage` 접근이 `SecurityError` 를 던집니다.
  - 문서 스크립트가 초기화(`DOMContentLoaded`)에서 저장소를 읽다가 예외로 중단되면 뒤의 차트 생성/목록 렌더링까지 전부 멈추므로,
    `<head>` 맨 앞에 **접근이 막힌 경우에만** 메모리 기반 저장소로 바꿔주는 스크립트를 끼워 넣습니다(정상 접근 환경에서는 아무 것도 하지 않음).
  - 미리보기(`fe-preview`, srcdoc)에도 같은 가드를 심습니다. 메모리 저장소이므로 새로고침 시 초기화됩니다(격리 유지).
- **CSP `script-src` 에 `https://cdn.tailwindcss.com` 허용** (`app.js`)
  - srcdoc/샌드박스 iframe 은 부모 문서의 CSP 를 상속하므로, 허용하지 않으면 Tailwind Play CDN 이 차단됩니다.
- **리치텍스트 편집 프레임의 CDN 스타일 반영**
  - 편집 프레임은 문서 스크립트를 실행하지 않으므로(`sandbox="allow-same-origin"`) Tailwind CSS 가 만들어지지 않습니다.
  - 그래서 **미리보기 iframe 에서만** 문서 스크립트를 실행해 만들어진 CSS(`document.styleSheets` 규칙)를 부모로 전달(`postMessage`)받아,
    편집 프레임의 `<head>` 에 `<style id="fe-injected-css">` 로 심습니다 → 편집 화면도 실제 페이지와 같은 스타일로 보입니다(차트 등 스크립트 산출물은 미리보기에서 확인).
  - CSS 수집은 CDN 로드 타이밍에 따라 달라지므로 주기적으로 재수집하고, 부모의 요청(`fe-css-request`)에도 응답합니다.

테이블: `tb_feature_categories`, `tb_feature_docs`. DDL은 `create_feature_tables.sql`.

---

## HTTPS 인증서 / 접속 오류 (`ERR_CERT_AUTHORITY_INVALID`)

증상: 브라우저 콘솔에 `GET https://localhost:3443/css/... net::ERR_CERT_AUTHORITY_INVALID` 가 뜨고
**API 호출(fetch)까지 차단되어** 화면 버튼(예: 평가 항목 추가)이 동작하지 않습니다.

원인은 자체 서명(self-signed) 인증서입니다. 브라우저는 CN(Common Name)을 무시하고 **SAN(Subject Alternative Name)** 만 검사하며,
SHA-1 서명·1024bit 키는 최신 브라우저에서 거부됩니다.

### 1) 인증서 재발급 (적용 완료)
`generate-certs.js` 가 SHA-256 / 2048bit / SAN(localhost, 127.0.0.1, ::1, 로컬 IP) 으로 인증서를 생성합니다.

```bash
node generate-certs.js     # private-key.pem, certificate.pem 재생성
```

### 2) 인증서 신뢰 등록 (권장, Windows)
경고를 없애려면 생성된 `certificate.pem` 을 신뢰된 루트에 등록합니다.
`install-cert.ps1` 이 관리자 권한 확인부터 등록까지 자동으로 처리합니다.

```powershell
# 관리자 권한 PowerShell, 서버 폴더에서 실행
cd E:\dev\gemini
powershell -ExecutionPolicy Bypass -File .\install-cert.ps1
```

등록 후 **브라우저의 모든 창을 닫았다가** 다시 실행해야 적용됩니다.

수동 등록:
```powershell
Import-Certificate -FilePath .\certificate.pem -CertStoreLocation Cert:\LocalMachine\Root
```

### 3) HTTP 보조 포트 (인증서 설정이 어려울 때)
`HTTP_PORT` 환경변수를 주면 HTTPS 와 **동시에 평문 HTTP** 로도 서비스합니다.

```bash
HTTP_PORT=3080 node app.js     # https://localhost:3443 + http://localhost:3080
```

이 경우 `http://localhost:3080` 으로 접속하면 인증서 경고 없이 동일 기능을 사용할 수 있습니다.
인증서 파일을 읽지 못하면 서버는 자동으로 HTTP 모드로 기동합니다.

---

## 미구현 / 다음 단계

- 인사평가: 다단계 결재 알림(메일), 평가 진행률 대시보드, 연도별 추이 그래프
- 인사평가: 항목별 배점 상한 검증(입력 단계 clamp)은 서버에서만 처리, UI 힌트 보강 필요
- 기능설명: 문서 버전 관리(이력/되돌리기), 리치텍스트 편집 시 `<script>` 실행(현재는 소스 모드에서만 편집)
- 공통: 다크모드에서 DataTable 본문 셀 배경 대비 개선(`public/css/dark-mode.css`)

## 변경 이력

- 기능설명 모듈 신규 추가 (분류 트리 + HTML 업로드/바로 보기/소스 수정)
- 기능설명: 리치텍스트(designMode iframe) 편집 모드 + 편집기 이미지 업로드 추가 (K-12)
- 기능설명: 샌드박스 문서의 Tailwind/차트 렌더링 보정 — 저장소 가드 주입, CSP에 cdn.tailwindcss.com 허용, 미리보기 CSS를 리치 편집 프레임에 반영 (K-12d)
- 인사평가 모듈 신규 추가 (정량·정성 항목, 본인→팀장→본부장→대표이사 순차 평가, 등급 자동 판정)
- `tb_user.team` 컬럼 제거 (팀은 부서로만 판정)
