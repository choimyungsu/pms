const db = require('../config/db');
const multer = require('multer');
const xlsx = require('xlsx');
const { cleanEvalText } = require('../utils/evalText');

/* ============================================================
 * 인사평가 모듈
 *  - 기존 테이블/화면과 완전히 분리된 신규 모듈 (tb_eval_*)
 *  - 평가 역할(팀장/본부장/대표)은 tb_eval_roles 로 관리
 *    → tb_user.role(admin/user) 기존 로직에 영향을 주지 않는다.
 *
 *  단계 체인
 *   level 1 (팀원)   : 본인 → 팀장 → 본부장 → 대표
 *   level 2 (팀장)   : 본인 → 본부장 → 대표
 *   level 3 (본부장) : 본인 → 대표
 *  평가자 미지정 단계는 체인에서 자동 제외된다.
 * ============================================================ */

const STAGE_META = {
    self: { key: 'self', label: '본인평가', short: '본인', color: 'primary', order: 1 },
    leader: { key: 'leader', label: '팀장평가', short: '팀장', color: 'info', order: 2 },
    division: { key: 'division', label: '본부장평가', short: '본부장', color: 'warning', order: 3 },
    ceo: { key: 'ceo', label: '대표이사평가', short: '대표', color: 'danger', order: 4 }
};

const LEVEL_LABEL = { 1: '팀원', 2: '팀장', 3: '본부장', 4: '대표이사' };

const ROLE_LABEL = {
    team_leader: '팀장',
    division_head: '본부장',
    ceo: '대표이사'
};

const DEFAULT_GRADES = [
    { code: 'S', name: '탁월', min_score: 90, max_score: 100, sort_order: 1, color: '#7c3aed' },
    { code: 'A', name: '우수', min_score: 80, max_score: 89.99, sort_order: 2, color: '#2563eb' },
    { code: 'B', name: '양호', min_score: 70, max_score: 79.99, sort_order: 3, color: '#0891b2' },
    { code: 'C', name: '보통', min_score: 60, max_score: 69.99, sort_order: 4, color: '#65a30d' },
    { code: 'D', name: '미흡', min_score: 0, max_score: 59.99, sort_order: 5, color: '#dc2626' }
];

/* ------------------------------------------------------------
 * 공통 헬퍼
 * ---------------------------------------------------------- */
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function toBool(v) {
    return Number(v) === 1 || v === true;
}

// 평가 기간(연도)별 평가 역할(팀장/본부장/대표) 조회
//  - periodId 가 주어지면 해당 기간에 등록된 역할만 사용한다 (25년/26년 평가자 분리)
//  - 해당 기간에 역할이 없을 때는 '기간 미지정(period_id IS NULL)' 레거시 역할만 폴백
//    → 다른 연도의 역할을 끌어오지 않으므로 연도 간 기준이 섞이지 않는다
//  - periodId 가 없으면 기간 무관(하위 호환)
async function getActor(userId, periodId) {
    const usePeriod = periodId !== null && periodId !== undefined && periodId !== '' && Number(periodId) > 0;
    let rows;
    if (usePeriod) {
        [rows] = await db.query(
            'SELECT eval_role, department_id, period_id FROM tb_eval_roles WHERE user_id = ? AND period_id = ?',
            [userId, periodId]
        );
        if (!rows.length) {
            [rows] = await db.query(
                'SELECT eval_role, department_id, period_id FROM tb_eval_roles WHERE user_id = ? AND period_id IS NULL',
                [userId]
            );
        }
    } else {
        [rows] = await db.query(
            'SELECT eval_role, department_id, period_id FROM tb_eval_roles WHERE user_id = ?',
            [userId]
        );
    }
    const roles = rows.map((r) => r.eval_role);
    return {
        userId,
        periodId: usePeriod ? Number(periodId) : null,
        roles,
        isTeamLeader: roles.includes('team_leader'),
        isDivisionHead: roles.includes('division_head'),
        isCeo: roles.includes('ceo'),
        isEvaluator: roles.length > 0,
        roleDeptId: rows.length ? rows[0].department_id : null
    };
}

// 단계 체인 계산
//  level 4(대표이사)는 자체평가만 하고 확정한다 (평가할 상위 평가자가 없음)
//  - 평가자가 배정되지 않은 단계는 체인에서 제외
//  - 같은 사람이 두 단계에 중복 배정되면 뒤 단계는 제외 (예: 팀장=본부장)
function buildChain(level, sheet) {
    if (level >= 4) return ['self'];

    const base = level === 3
        ? ['self', 'ceo']
        : level === 2
            ? ['self', 'division', 'ceo']
            : ['self', 'leader', 'division', 'ceo'];

    const used = new Set([sheet.evaluatee_id]);
    const out = [];
    base.forEach((stage) => {
        if (stage === 'self') { out.push('self'); return; }
        const owner = stage === 'leader'
            ? sheet.leader_id
            : stage === 'division'
                ? sheet.division_id
                : sheet.ceo_id;
        if (!owner) return;
        if (used.has(owner)) return;
        used.add(owner);
        out.push(stage);
    });
    return out;
}

// 단계 순서(정규 순서)
const STAGE_ORDER = ['self', 'leader', 'division', 'ceo'];

// 결재선(단계 배열) 정규화: 유효 단계만, 'self' 포함, 정규 순서, 중복 제거
function normalizeStages(list) {
    const arr = Array.isArray(list)
        ? list
        : String(list || '').split(',').map((x) => String(x || '').trim()).filter(Boolean);
    const set = new Set(['self']);
    arr.forEach((st) => { if (STAGE_META[st] && st !== 'self') set.add(st); });
    return STAGE_ORDER.filter((st) => set.has(st));
}

// 특정 단계의 담당자 id
function stageOwner(sheet, stage) {
    switch (stage) {
        case 'self': return sheet.evaluatee_id;
        case 'leader': return sheet.leader_id;
        case 'division': return sheet.division_id;
        case 'ceo': return sheet.ceo_id;
        default: return null;
    }
}

// 가중 합계 → 100점 환산
function computeTotal(items, answerMap) {
    let weighted = 0;
    let maxWeighted = 0;
    let scored = 0;

    items.forEach((item) => {
        const a = answerMap[item.id];
        const score = a ? num(a.score) : null;
        const max = Number(item.max_score) || 100;
        const weight = Number(item.weight) || 1;
        maxWeighted += max * weight;
        if (score !== null) {
            weighted += score * weight;
            scored += 1;
        }
    });

    if (!scored || !maxWeighted) return null;
    return Math.round((weighted / maxWeighted) * 100 * 100) / 100;
}

// 점수 → 등급
function pickGrade(grades, score) {
    if (score === null || score === undefined) return null;
    const s = Number(score);
    const hit = grades.find((g) => s >= Number(g.min_score) && s <= Number(g.max_score));
    if (hit) return hit;
    // 경계값 보정: 가장 가까운 등급
    let best = null;
    let diff = Infinity;
    grades.forEach((g) => {
        const d = Math.min(Math.abs(s - Number(g.min_score)), Math.abs(s - Number(g.max_score)));
        if (d < diff) { diff = d; best = g; }
    });
    return best;
}

// 기간별 등급표 (없으면 기본값)
async function loadGrades(periodId) {
    const [rows] = await db.query(
        `SELECT * FROM tb_eval_grades
          WHERE period_id = ? OR period_id IS NULL
          ORDER BY sort_order, min_score DESC`,
        [periodId]
    );
    const scoped = rows.filter((g) => Number(g.period_id) === Number(periodId));
    return (scoped.length ? scoped : rows).sort((a, b) => Number(b.min_score) - Number(a.min_score));
}

// 기본 등급표 보장
async function ensureGrades(periodId) {
    const [rows] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_grades WHERE period_id = ?', [periodId]);
    if (Number(rows[0].c) > 0) return;
    for (const g of DEFAULT_GRADES) {
        await db.query(
            `INSERT INTO tb_eval_grades (period_id, code, name, min_score, max_score, sort_order, color)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [periodId, g.code, g.name, g.min_score, g.max_score, g.sort_order, g.color]
        );
    }
}

// 현재(또는 지정) 기간 로드
async function loadPeriod(periodId) {
    if (periodId) {
        const [rows] = await db.query('SELECT * FROM tb_eval_periods WHERE id = ?', [periodId]);
        if (rows[0]) return rows[0];
        // 잘못된 id 로 들어온 경우 현재 기간으로 대체 (기간이 있는데 "없음" 경고가 뜨는 것 방지)
    }
    const [rows] = await db.query(
        'SELECT * FROM tb_eval_periods ORDER BY is_current DESC, year DESC LIMIT 1'
    );
    return rows[0] || null;
}

async function loadItems(periodId) {
    const [rows] = await db.query(
        `SELECT * FROM tb_eval_items
          WHERE period_id = ? AND is_active = 1
          ORDER BY item_type, sort_order, id`,
        [periodId]
    );
    return rows;
}

/* ------------------------------------------------------------
 * 평가 항목 유형(그룹) / 소속별 매핑
 *   - tb_eval_item_groups : 기술부서 / 사업부서 / 임원용 등 항목 유형
 *   - tb_eval_group_maps  : map_type('department' | 'level' | 'user') + target_id → group_id
 *   - tb_eval_items.group_id 가 NULL 이면 "공통 항목" (모든 대상자에게 적용)
 *
 * 적용 우선순위: 개인(user) → 직책/레벨(level) → 소속 부서(department)
 * 매핑이 하나도 없으면 기존 동작과 동일하게 전체 항목을 적용한다.
 * ---------------------------------------------------------- */
async function loadGroups(periodId) {
    const [rows] = await db.query(
        `SELECT * FROM tb_eval_item_groups
          WHERE period_id = ?
          ORDER BY sort_order, id`,
        [periodId]
    );
    return rows;
}

async function loadMaps(periodId) {
    const [rows] = await db.query(
        `SELECT m.*, g.name AS group_name
           FROM tb_eval_group_maps m
           JOIN tb_eval_item_groups g ON g.id = m.group_id
          WHERE m.period_id = ?
          ORDER BY m.map_type, m.target_id`,
        [periodId]
    );
    return rows;
}

// 매핑 목록에서 대상자(sheet)에게 적용할 유형 id 선택 (user > level > department)
function pickGroupId(maps, sheet) {
    const find = (type, target) => {
        if (target === null || target === undefined || target === '') return null;
        const hit = maps.find((m) => m.map_type === type && Number(m.target_id) === Number(target));
        return hit ? Number(hit.group_id) : null;
    };
    const byUser = find('user', sheet.evaluatee_id);
    if (byUser !== null) return byUser;
    const byLevel = find('level', sheet.eval_level);
    if (byLevel !== null) return byLevel;
    return find('department', sheet.department_id);
}

/**
 * 평가서 대상자에게 적용할 평가 항목 계산
 *  - 유형/매핑이 설정되지 않았거나 매핑이 없는 대상자는 전체 활성 항목 (기존 동작 유지)
 *  - 매핑이 있으면  공통(group_id IS NULL) + 해당 유형 항목
 * @returns {{ items: object[], group: object|null, mapped: boolean, allItems: object[] }}
 */
async function resolveItemsForSheet(periodId, sheet) {
    const all = await loadItems(periodId);
    const none = { items: all, group: null, mapped: false, allItems: all };
    if (!all.length) return none;

    const groups = await loadGroups(periodId);
    if (!groups.length) return none;

    const maps = await loadMaps(periodId);
    if (!maps.length) return none;

    const gid = pickGroupId(maps, sheet);
    if (gid === null) return none;

    const group = groups.find((g) => Number(g.id) === gid) || null;
    if (!group) return none;

    const items = all.filter(
        (it) => it.group_id === null || it.group_id === undefined || Number(it.group_id) === gid
    );
    return { items, group, mapped: true, allItems: all };
}

// 시트 + 대상자/평가자 이름
async function loadSheet(sheetId) {
    const [rows] = await db.query(
        `SELECT s.*,
                e.name AS evaluatee_display_name,
                l.name AS leader_name,
                dh.name AS division_name_user,
                c.name AS ceo_name_user
           FROM tb_eval_sheets s
           LEFT JOIN tb_user e ON e.id = s.evaluatee_id
           LEFT JOIN tb_user l ON l.id = s.leader_id
           LEFT JOIN tb_user dh ON dh.id = s.division_id
           LEFT JOIN tb_user c ON c.id = s.ceo_id
          WHERE s.id = ?`,
        [sheetId]
    );
    return rows[0] || null;
}

async function loadAnswers(sheetId) {
    const [rows] = await db.query('SELECT * FROM tb_eval_answers WHERE sheet_id = ?', [sheetId]);
    return rows;
}

function answerMatrix(rows) {
    // { [stage]: { [itemId]: {content, score, comment} } }
    const m = {};
    rows.forEach((r) => {
        m[r.stage] = m[r.stage] || {};
        m[r.stage][r.item_id] = {
            content: r.content || '',
            score: r.score === null ? null : Number(r.score),
            comment: r.comment || ''
        };
    });
    return m;
}

function splitStages(s) {
    return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function nextStage(sheet, chain, justDone) {
    const idx = chain.indexOf(justDone);
    return idx >= 0 && idx + 1 < chain.length ? chain[idx + 1] : null;
}

/* ------------------------------------------------------------
 * 메인 페이지
 * ---------------------------------------------------------- */
exports.getEvalPage = async (req, res) => {
    const user = req.session.user;
    try {
        const period = await loadPeriod(req.query.period_id);
        // 평가 역할은 기간(연도)별로 분리되어 있다
        const actor = await getActor(user.id, period ? period.id : null);

        const [periods] = await db.query('SELECT * FROM tb_eval_periods ORDER BY year DESC');

        let mySheets = [];
        let pending = [];
        let teamSheets = [];
        let allSheets = [];

        if (period) {
            // 내 평가서
            const [mine] = await db.query(
                `SELECT s.*, u.name AS evaluatee_display_name
                   FROM tb_eval_sheets s
                   LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                  WHERE s.period_id = ? AND s.evaluatee_id = ?`,
                [period.id, user.id]
            );
            mySheets = mine;

            // 내가 평가해야 하는 건
            const conds = [];
            const params = [period.id];
            if (actor.isTeamLeader) { conds.push('s.leader_id = ?'); params.push(user.id); }
            if (actor.isDivisionHead) { conds.push('s.division_id = ?'); params.push(user.id); }
            if (actor.isCeo) { conds.push('s.ceo_id = ?'); params.push(user.id); }

            if (conds.length) {
                const [rows] = await db.query(
                    `SELECT s.*, u.name AS evaluatee_display_name,
                            l.name AS leader_name,
                            dh.name AS division_name_user,
                            c.name AS ceo_name_user
                       FROM tb_eval_sheets s
                       LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                       LEFT JOIN tb_user l ON l.id = s.leader_id
                       LEFT JOIN tb_user dh ON dh.id = s.division_id
                       LEFT JOIN tb_user c ON c.id = s.ceo_id
                      WHERE s.period_id = ? AND (${conds.join(' OR ')})
                      ORDER BY s.eval_level DESC, u.name`,
                    params
                );
                // 평가 대상 목록 정제
                //   1) 내가 담당하는 단계가 실제 결재선(stages)에 포함되어 있을 것
                //      (팀장/본부장 id 만 남아 있고 단계가 빠진 평가서는 제외)
                //   2) 조직도 기준 자동 배정 평가서는 내 역할 범위(부서 계보) 안의 대상자일 것
                //      → 예전에 전사 공통 폴백으로 배정된 다른 조직 인원이 섞여 보이던 문제 해결
                //   3) 관리자가 결재선을 수동 조정한 평가서(chain_manual)는 그대로 유지
                const roleCtx = await loadRoleContext(period.id);
                pending = rows.filter((s) => {
                    const chain = splitStages(s.stages);
                    const myStages = chain.filter((st) => stageOwner(s, st) === user.id);
                    if (!myStages.length) return false;
                    if (Number(s.chain_manual) === 1) return true;
                    return myStages.some((st) => stageInOrgScope(s, st, user, actor, roleCtx));
                });
            }

            // 관리자: 전체 현황
            if (user.role === 'admin') {
                const [rows] = await db.query(
                    `SELECT s.*, u.name AS evaluatee_display_name,
                            l.name AS leader_name,
                            dh.name AS division_name_user,
                            c.name AS ceo_name_user
                       FROM tb_eval_sheets s
                       LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                       LEFT JOIN tb_user l ON l.id = s.leader_id
                       LEFT JOIN tb_user dh ON dh.id = s.division_id
                       LEFT JOIN tb_user c ON c.id = s.ceo_id
                      WHERE s.period_id = ?
                      ORDER BY s.eval_level DESC, u.name`,
                    [period.id]
                );
                allSheets = rows;
                teamSheets = rows;
            }
        }

        // 각 시트의 "내가 지금 할 수 있는 단계" 표시
        //   - myStage: 결재선상 내 단계이고 아직 미제출 + **앞 단계가 모두 제출 완료** → 지금 내 차례
        //   - waitingStage: 내 단계지만 앞 단계가 아직 진행 중 → 아직 평가할 수 없음 (대기)
        const annotate = (sheet) => {
            const chain = splitStages(sheet.stages);
            const done = splitStages(sheet.submitted_stages);
            const next = chain.find((s) => !done.includes(s)) || null;
            const myOpen = chain.filter((st) => stageOwner(sheet, st) === user.id && !done.includes(st));
            const myStage = myOpen.find((st) =>
                chain.slice(0, chain.indexOf(st)).every((x) => done.includes(x))
            ) || null;
            const waitingStage = myStage ? null : (myOpen[0] || null);
            return {
                ...sheet,
                chain,
                done,
                nextStage: next,
                myStage,
                waitingStage,
                canAct: !!myStage,
                finalScore: sheet.grade_override
                    ? sheet.final_total
                    : (sheet.ceo_total ?? sheet.division_total ?? sheet.leader_total ?? sheet.self_total)
            };
        };

        const [items] = period ? [await loadItems(period.id)] : [[]];

        // 평가 대상: 지금 내 차례인 건 / 아직 이전 단계가 진행 중인 건(대기)으로 분리
        const pendingAnnotated = pending.map(annotate);
        const pendingActionable = pendingAnnotated.filter((s) => s.canAct);
        const pendingWaiting = pendingAnnotated.filter((s) => !s.canAct && s.waitingStage);

        // 탭 상태 (?tab=) — 평가 기간을 바꿔도 보던 탭을 유지한다
        const TAB_KEYS = ['mine', 'pending', 'all', 'admin'];
        const tabParam = String(req.query.tab || '').toLowerCase();
        let activeTab = TAB_KEYS.includes(tabParam) ? tabParam : (period ? 'mine' : 'admin');
        if (user.role !== 'admin' && (activeTab === 'all' || activeTab === 'admin')) {
            activeTab = 'mine';
        }
        if (!period) activeTab = 'admin';

        res.render('eval/index', {
            currentUser: user,
            page: 'eval',
            actor,
            period,
            periods,
            items,
            activeTab,
            mySheets: mySheets.map(annotate),
            pending: pendingActionable.concat(pendingWaiting),
            pendingActionable,
            pendingWaiting,
            allSheets: allSheets.map(annotate),
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            roleLabel: ROLE_LABEL,
            message: req.session.message,
            error: req.session.error
        });
        req.session.message = null;
        req.session.error = null;
    } catch (err) {
        console.error('[eval] 메인 페이지 오류:', err.code || err.message);
        req.session.error = '인사평가 페이지를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/');
    }
};

/* ------------------------------------------------------------
 * 평가서 작성 페이지
 * ---------------------------------------------------------- */
exports.getSheetPage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const stage = req.query.stage;

    try {
        const sheet = await loadSheet(id);
        if (!sheet) {
            req.session.error = '평가서를 찾을 수 없습니다.';
            return res.redirect('/eval');
        }

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        // 접근 가능 단계 계산
        const myStages = chain.filter((st) => stageOwner(sheet, st) === user.id);

        let activeStage = stage;
        if (!activeStage) {
            // 내가 아직 제출하지 않은 단계 우선, 없으면 내 단계 마지막
            activeStage = myStages.find((st) => !done.includes(st)) || myStages[myStages.length - 1];
        }

        const isAdmin = user.role === 'admin';

        // 관리자는 열람만 가능(대상 단계 지정), 평가자는 본인 단계만
        if (!myStages.length && !isAdmin) {
            req.session.error = '이 평가서에 접근할 권한이 없습니다.';
            return res.redirect('/eval');
        }
        if (!activeStage) {
            activeStage = chain.find((st) => !done.includes(st)) || chain[chain.length - 1];
        }
        if (!chain.includes(activeStage)) {
            req.session.error = '해당 평가 단계가 존재하지 않습니다.';
            return res.redirect('/eval');
        }

        const period = await loadPeriod(sheet.period_id);
        // 소속/직책 매핑에 따라 대상자에게 적용할 항목만 추출 (미설정 시 전체 항목)
        const resolved = await resolveItemsForSheet(sheet.period_id, sheet);
        const items = resolved.items;
        const itemGroup = resolved.group;
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const grades = await loadGrades(sheet.period_id);

        // 편집 가능 여부
        const stageIndex = chain.indexOf(activeStage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        const alreadyDone = done.includes(activeStage);
        const isOwner = stageOwner(sheet, activeStage) === user.id;
        // 관리자는 등급 확정 외에는 작성 불가, 열람만
        const canEdit = isOwner && !alreadyDone && prevDone && sheet.status !== 'finalized';

        // 열람 범위: 본인 단계까지의 기록만 노출 (평가자 간 비공개)
        const visibleStages = chain.slice(0, stageIndex + 1);

        res.render('eval/sheet', {
            currentUser: user,
            page: 'eval',
            sheet,
            period,
            items,
            itemGroup,
            matrix,
            grades,
            activeStage,
            chain,
            done,
            visibleStages,
            canEdit,
            alreadyDone,
            prevDone,
            isOwner,
            isAdmin,
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            message: req.session.message,
            error: req.session.error
        });
        req.session.message = null;
        req.session.error = null;
    } catch (err) {
        console.error('[eval] 평가서 페이지 오류:', err.code || err.message);
        req.session.error = '평가서를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/eval');
    }
};

/* ------------------------------------------------------------
 * 결과 조회 페이지
 * ---------------------------------------------------------- */
exports.getResultPage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;

    try {
        const sheet = await loadSheet(id);
        if (!sheet) {
            req.session.error = '평가서를 찾을 수 없습니다.';
            return res.redirect('/eval');
        }

        const actor = await getActor(user.id, sheet.period_id);
        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);
        const isAdmin = user.role === 'admin';
        const involved = chain.some((st) => stageOwner(sheet, st) === user.id);

        if (!isAdmin && !involved) {
            req.session.error = '결과를 조회할 권한이 없습니다.';
            return res.redirect('/eval');
        }

        const period = await loadPeriod(sheet.period_id);
        // 소속/직책 매핑에 따라 대상자에게 적용할 항목만 추출 (미설정 시 전체 항목)
        const resolved = await resolveItemsForSheet(sheet.period_id, sheet);
        const items = resolved.items;
        const itemGroup = resolved.group;
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const grades = await loadGrades(sheet.period_id);

        // 대상자 본인은 확정된 결과만 볼 수 있다.
        const isSelf = sheet.evaluatee_id === user.id;
        const visible = isAdmin || !isSelf || sheet.status === 'finalized';

        const finalScore = sheet.grade_override
            ? sheet.final_total
            : (sheet.ceo_total ?? sheet.division_total ?? sheet.leader_total ?? sheet.self_total);
        const grade = sheet.grade_override
            ? grades.find((g) => g.code === sheet.grade_override) || null
            : pickGrade(grades, finalScore);

        res.render('eval/result', {
            currentUser: user,
            page: 'eval',
            sheet,
            period,
            items,
            itemGroup,
            matrix,
            grades,
            chain,
            done,
            visible,
            finalScore,
            grade,
            isAdmin,
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            gradeJson: JSON.stringify(grades)
        });
    } catch (err) {
        console.error('[eval] 결과 페이지 오류:', err.code || err.message);
        req.session.error = '결과를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/eval');
    }
};

/* ------------------------------------------------------------
 * 평가서 API
 * ---------------------------------------------------------- */

// 임시 저장
exports.saveAnswers = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { stage, answers } = req.body || {};

    try {
        if (!STAGE_META[stage]) return res.status(400).json({ message: '잘못된 평가 단계입니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        if (!chain.includes(stage)) return res.status(400).json({ message: '해당 단계가 적용되지 않았습니다.' });
        if (stageOwner(sheet, stage) !== user.id) return res.status(403).json({ message: '작성 권한이 없습니다.' });
        if (done.includes(stage)) return res.status(409).json({ message: '이미 제출된 단계입니다.' });

        const stageIndex = chain.indexOf(stage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        if (!prevDone) return res.status(409).json({ message: '이전 단계가 아직 완료되지 않았습니다.' });
        if (sheet.status === 'finalized') return res.status(409).json({ message: '확정된 평가서는 수정할 수 없습니다.' });

        const list = answers && typeof answers === 'object' ? answers : {};
        const itemIds = Object.keys(list);

        for (const itemId of itemIds) {
            const a = list[itemId] || {};
            await db.query(
                `INSERT INTO tb_eval_answers (sheet_id, item_id, stage, content, score, comment)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE content = VALUES(content), score = VALUES(score), comment = VALUES(comment)`,
                [
                    sheet.id,
                    itemId,
                    stage,
                    a.content === undefined ? null : a.content,
                    a.score === undefined || a.score === '' ? null : a.score,
                    a.comment === undefined ? null : a.comment
                ]
            );
        }

        res.json({ message: '임시 저장되었습니다.' });
    } catch (err) {
        console.error('[eval] 임시저장 오류:', err.code || err.message);
        res.status(500).json({ message: '임시 저장 중 오류가 발생했습니다.' });
    }
};

// 제출
exports.submitStage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { stage } = req.body || {};

    try {
        if (!STAGE_META[stage]) return res.status(400).json({ message: '잘못된 평가 단계입니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        if (!chain.includes(stage)) return res.status(400).json({ message: '해당 단계가 적용되지 않았습니다.' });
        if (stageOwner(sheet, stage) !== user.id) return res.status(403).json({ message: '제출 권한이 없습니다.' });
        if (done.includes(stage)) return res.status(409).json({ message: '이미 제출된 단계입니다.' });

        const stageIndex = chain.indexOf(stage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        if (!prevDone) return res.status(409).json({ message: '이전 단계가 아직 완료되지 않았습니다.' });

        // 소속/직책 매핑에 따라 대상자에게 적용할 항목만 검증/집계 (미설정 시 전체 항목)
        const items = (await resolveItemsForSheet(sheet.period_id, sheet)).items;
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const stageAnswers = matrix[stage] || {};

        // 필수 항목 검증 (본인/팀장 평가는 서술 필수, 상위 단계는 점수만 있어도 허용)
        const missing = [];
        items.forEach((item) => {
            if (!toBool(item.is_required)) return;
            const a = stageAnswers[item.id];
            const hasContent = a && String(a.content || '').trim().length > 0;
            const hasScore = a && a.score !== null && a.score !== undefined && a.score !== '';
            if (stage === 'self' || stage === 'leader') {
                if (!hasContent && !hasScore) missing.push(item.name);
            } else if (!hasScore) {
                missing.push(item.name);
            }
        });

        if (missing.length) {
            return res.status(400).json({
                message: '필수 항목이 비어 있습니다: ' + missing.slice(0, 3).join(', ') + (missing.length > 3 ? ' 외 ' + (missing.length - 3) + '건' : '')
            });
        }

        const total = computeTotal(items, stageAnswers);
        const grades = await loadGrades(sheet.period_id);
        const grade = pickGrade(grades, total);

        // 단계별 합계 컬럼
        const totalCol = { self: 'self_total', leader: 'leader_total', division: 'division_total', ceo: 'ceo_total' }[stage];
        const atCol = { self: 'self_submitted_at', leader: 'leader_submitted_at', division: 'division_submitted_at', ceo: 'ceo_submitted_at' }[stage];

        const newDone = [...done, stage];
        const next = nextStage(sheet, chain, stage);

        const sets = [
            'submitted_stages = ?',
            'current_stage = ?',
            `${totalCol} = ?`,
            `${atCol} = NOW()`
        ];
        const params = [newDone.join(','), next || 'done', total];

        // 마지막 단계면 확정
        if (!next) {
            const finalScore = total;
            const finalGrade = grade ? grade.code : null;
            sets.push('status = ?', 'final_total = ?', 'final_grade = ?');
            params.push('finalized', finalScore, finalGrade);
        }

        params.push(sheet.id);
        await db.query(`UPDATE tb_eval_sheets SET ${sets.join(', ')} WHERE id = ?`, params);

        res.json({
            message: next ? '제출되었습니다.' : '제출 완료되어 평가가 확정되었습니다.',
            nextStage: next,
            total,
            grade: grade ? grade.code : null,
            finalized: !next
        });
    } catch (err) {
        console.error('[eval] 제출 오류:', err.code || err.message);
        res.status(500).json({ message: '제출 중 오류가 발생했습니다.' });
    }
};

// 관리자: 등급 강제 지정 / 확정 취소
exports.setGrade = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { grade_override } = req.body || {};

    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const value = grade_override ? String(grade_override) : null;
        await db.query('UPDATE tb_eval_sheets SET grade_override = ? WHERE id = ?', [value, id]);
        res.json({ message: value ? '등급이 조정되었습니다.' : '등급 조정이 해제되었습니다.' });
    } catch (err) {
        console.error('[eval] 등급 지정 오류:', err.code || err.message);
        res.status(500).json({ message: '등급 지정 중 오류가 발생했습니다.' });
    }
};

// 관리자: 시트 삭제 (부서 변경 등으로 재생성이 필요할 때 사용)
//  - 평가서 + 그에 속한 답변을 함께 삭제한다.
//  - 부서/직책이 변경된 대상자는 삭제 후 '평가서 생성'을 다시 실행하면 최신 조직 기준으로 재생성된다.
exports.deleteSheet = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const [ans] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_answers WHERE sheet_id = ?', [id]);
        const answerCount = Number(ans[0] && ans[0].c) || 0;

        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            // FK ON DELETE CASCADE 로도 지워지지만, 실환경 스키마가 다를 수 있어 명시적으로 삭제
            await conn.query('DELETE FROM tb_eval_answers WHERE sheet_id = ?', [id]);
            await conn.query('DELETE FROM tb_eval_sheets WHERE id = ?', [id]);
            await conn.commit();
        } catch (txErr) {
            await conn.rollback();
            throw txErr;
        } finally {
            conn.release();
        }

        const name = sheet.evaluatee_display_name || sheet.evaluatee_name || '대상자';
        res.json({
            message: `${name} 평가서를 삭제했습니다.${answerCount ? ` (답변 ${answerCount}건 함께 삭제)` : ''}`
                + ' 재생성이 필요하면 [기간 · 항목 관리] 탭에서 평가서를 다시 생성하세요.',
            deleted: Number(id),
            answers: answerCount
        });
    } catch (err) {
        console.error('[eval] 시트 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자: 평가서 결재선(평가자/진행단계) 조회 · 수정
 *   - 조직도(tb_dept.parent_id) 기준 자동 배정이 실제 조직과 다를 때
 *     관리자가 평가자(팀장/본부장/대표)와 단계 구성을 직접 조정한다.
 *   - 이미 제출된 단계는 임의로 지우거나 평가자를 바꿀 수 없다
 *     (먼저 확정 취소/재진행 후 조정 — 답변 귀속이 어긋나는 것을 방지)
 * ---------------------------------------------------------- */

// 결재선 편집 UI용: 사용자 목록 + 시트의 현재 결재선
exports.getSheetChain = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const sheet = await loadSheet(req.params.id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const [users] = await db.query(
            `SELECT u.id, u.name, u.department_id, d.text AS dept_name
               FROM tb_user u
               LEFT JOIN tb_dept d ON d.id = u.department_id
              WHERE u.is_resigned = 0
              ORDER BY d.text, u.name`
        );

        res.json({
            sheetId: sheet.id,
            evaluatee: {
                id: sheet.evaluatee_id,
                name: sheet.evaluatee_display_name || sheet.evaluatee_name || '',
                dept_name: sheet.dept_name || '',
                eval_level: sheet.eval_level
            },
            chain: splitStages(sheet.stages),
            done: splitStages(sheet.submitted_stages),
            current_stage: sheet.current_stage,
            status: sheet.status,
            leader_id: sheet.leader_id || null,
            division_id: sheet.division_id || null,
            ceo_id: sheet.ceo_id || null,
            leader_name: sheet.leader_name || null,
            division_name: sheet.division_name_user || null,
            ceo_name: sheet.ceo_name_user || null,
            users
        });
    } catch (err) {
        console.error('[eval] 결재선 조회 오류:', err.code || err.message);
        res.status(500).json({ message: '결재선 정보를 불러오지 못했습니다.' });
    }
};

// 결재선 저장: { leader_id, division_id, ceo_id, stages: ['self','leader',...] }
exports.updateSheetChain = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const sheet = await loadSheet(req.params.id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const body = req.body || {};
        const chain = normalizeStages(body.stages);
        const done = splitStages(sheet.submitted_stages);

        // 단계별 평가자 id (null 허용)
        const toId = (v) => {
            if (v === null || v === undefined || v === '' || Number(v) === 0) return null;
            const n = Number(v);
            return Number.isFinite(n) && n > 0 ? n : null;
        };
        const owners = {
            leader: toId(body.leader_id),
            division: toId(body.division_id),
            ceo: toId(body.ceo_id)
        };

        // 1) 단계에는 반드시 담당 평가자가 있어야 한다
        const missing = chain.filter((st) => st !== 'self' && !owners[st]);
        if (missing.length) {
            return res.status(400).json({
                message: '평가자가 지정되지 않은 단계가 있습니다: '
                    + missing.map((st) => STAGE_META[st].label).join(', ')
            });
        }

        // 2) 평가자는 실존 사용자(재직자)여야 하며, 자기 자신/중복 배정 불가
        const ids = Object.values(owners).filter(Boolean);
        if (ids.length) {
            const [rows] = await db.query(
                `SELECT id, name FROM tb_user WHERE id IN (${ids.map(() => '?').join(',')}) AND is_resigned = 0`,
                ids
            );
            const found = new Set(rows.map((r) => Number(r.id)));
            const unknown = ids.filter((id) => !found.has(Number(id)));
            if (unknown.length) {
                return res.status(400).json({ message: '평가자로 지정할 수 없는 사용자가 포함되어 있습니다.' });
            }
        }
        if (ids.some((id) => Number(id) === Number(sheet.evaluatee_id))) {
            return res.status(400).json({ message: '평가 대상자 본인은 평가자가 될 수 없습니다.' });
        }
        const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
        if (dupIds.length) {
            return res.status(400).json({ message: '같은 사람을 여러 단계의 평가자로 지정할 수 없습니다.' });
        }

        // 3) 이미 제출된 단계는 제외/평가자 변경 불가
        const removedDone = done.filter((st) => !chain.includes(st));
        if (removedDone.length) {
            return res.status(409).json({
                message: '이미 제출된 단계는 결재선에서 뺄 수 없습니다: '
                    + removedDone.map((st) => STAGE_META[st].label || st).join(', ')
                    + ' (확정 취소 후 조정하세요)'
            });
        }
        const changedDone = Object.keys(owners).filter((st) => {
            if (!done.includes(st)) return false;
            return Number(stageOwner(sheet, st) || 0) !== Number(owners[st] || 0);
        });
        if (changedDone.length) {
            return res.status(409).json({
                message: '이미 제출된 단계의 평가자는 변경할 수 없습니다: '
                    + changedDone.map((st) => STAGE_META[st].label).join(', ')
                    + ' (확정 취소 후 조정하세요)'
            });
        }

        // 4) 다음 단계/상태 재계산
        const next = chain.find((st) => !done.includes(st)) || null;
        const sets = ['leader_id = ?', 'division_id = ?', 'ceo_id = ?', 'stages = ?', 'current_stage = ?', 'chain_manual = 1'];
        const params = [owners.leader, owners.division, owners.ceo, chain.join(','), next || 'done'];

        if (!next) {
            // 모든 단계가 완료 → 확정 (마지막 단계 점수 또는 기존 최종값 사용)
            const grades = await loadGrades(sheet.period_id);
            let finalScore = null;
            for (let i = chain.length - 1; i >= 0; i -= 1) {
                const v = sheet[`${chain[i]}_total`];
                if (v !== null && v !== undefined) { finalScore = Number(v); break; }
            }
            const grade = pickGrade(grades, finalScore);
            sets.push('status = ?', 'final_total = ?');
            params.push('finalized', finalScore);
            if (!sheet.grade_override) {
                sets.push('final_grade = ?');
                params.push(grade ? grade.code : null);
            }
        } else if (sheet.status === 'finalized') {
            // 확정 취소 없이 단계가 추가된 경우 → 다시 진행중으로
            sets.push('status = ?', 'final_total = NULL', 'final_grade = NULL');
            params.push('in_progress');
        }

        params.push(sheet.id);
        await db.query(`UPDATE tb_eval_sheets SET ${sets.join(', ')} WHERE id = ?`, params);

        res.json({
            message: `${sheet.evaluatee_display_name || sheet.evaluatee_name || '대상자'} 평가서의 결재선이 변경되었습니다.`
                + ` (${chain.map((st) => STAGE_META[st].short).join(' → ')})`,
            chain,
            done,
            current_stage: next || 'done',
            status: next ? 'in_progress' : 'finalized',
            leader_id: owners.leader,
            division_id: owners.division,
            ceo_id: owners.ceo
        });
    } catch (err) {
        console.error('[eval] 결재선 저장 오류:', err.code || err.message);
        res.status(500).json({ message: '결재선 저장 중 오류가 발생했습니다.' });
    }
};

// 관리자: 조직도 기준 결재선 일괄 재계산 (진행 전 평가서만)
//   - body: { period_id, include_started?: true }
//   - 이미 단계가 제출된 평가서는 답변 귀속을 지키기 위해 건드리지 않는다.
exports.reapplyOrgChains = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const { period_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const period = await loadPeriod(period_id);
        if (!period) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        const ctx = await loadRoleContext(period.id);

        const [sheets] = await db.query(
            `SELECT s.id, s.evaluatee_id, s.leader_id, s.division_id, s.ceo_id, s.stages,
                    s.submitted_stages, s.current_stage, s.status, s.eval_level, s.department_id,
                    u.name AS evaluatee_name, u.department_id AS user_dept
               FROM tb_eval_sheets s
               JOIN tb_user u ON u.id = s.evaluatee_id
              WHERE s.period_id = ?`,
            [period.id]
        );

        let updated = 0;
        let skipped = 0;
        let changed = 0;

        for (const s of sheets) {
            const started = String(s.submitted_stages || '').trim().length > 0 || s.status === 'finalized';
            if (started) { skipped += 1; continue; }

            const level = ctx.levelOf(s.evaluatee_id) || s.eval_level;
            const ev = resolveEvaluators(
                { id: s.evaluatee_id, department_id: s.user_dept || s.department_id },
                level,
                ctx
            );
            const newSheet = {
                evaluatee_id: s.evaluatee_id,
                leader_id: ev.leader,
                division_id: ev.division,
                ceo_id: ev.ceo
            };
            const chain = buildChain(level, newSheet);

            const same = Number(s.leader_id || 0) === Number(newSheet.leader_id || 0)
                && Number(s.division_id || 0) === Number(newSheet.division_id || 0)
                && Number(s.ceo_id || 0) === Number(newSheet.ceo_id || 0)
                && String(s.stages || '') === chain.join(',');
            if (same) { skipped += 1; continue; }

            await db.query(
                `UPDATE tb_eval_sheets
                    SET leader_id = ?, division_id = ?, ceo_id = ?, stages = ?,
                        current_stage = ?, submitted_stages = '', chain_manual = 0
                  WHERE id = ?`,
                [newSheet.leader_id, newSheet.division_id, newSheet.ceo_id, chain.join(','), chain[0] || 'self', s.id]
            );
            updated += 1;
            changed += 1;
        }

        res.json({
            message: `조직도 기준으로 결재선 ${updated}건을 다시 계산했습니다.`
                + (skipped ? ` (진행중이거나 변경 없음 ${skipped}건 유지)` : '')
                + (skipped ? '' : ''),
            updated,
            skipped
        });
    } catch (err) {
        console.error('[eval] 결재선 재계산 오류:', err.code || err.message);
        res.status(500).json({ message: '결재선 재계산 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 기간
 * ---------------------------------------------------------- */
exports.listPeriods = async (req, res) => {
    try {
        const [rows] = await db.query('SELECT * FROM tb_eval_periods ORDER BY year DESC');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.createPeriod = async (req, res) => {
    try {
        const { year, title, self_due, leader_due, division_due, ceo_due } = req.body || {};
        const y = Number(year);
        if (!y || y < 2000 || y > 2100) {
            return res.status(400).json({ message: '연도를 올바르게 입력해 주세요.' });
        }

        const [dup] = await db.query('SELECT id FROM tb_eval_periods WHERE year = ?', [y]);
        if (dup.length) return res.status(409).json({ message: '해당 연도의 평가 기간이 이미 있습니다.' });

        const [r] = await db.query(
            `INSERT INTO tb_eval_periods (year, title, self_due, leader_due, division_due, ceo_due)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [y, title || `${y}년 인사평가`, self_due || null, leader_due || null, division_due || null, ceo_due || null]
        );

        // 첫 기간이면 current 로
        const [cnt] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_periods');
        if (Number(cnt[0].c) === 1) {
            await db.query('UPDATE tb_eval_periods SET is_current = 1 WHERE id = ?', [r.insertId]);
        }

        await ensureGrades(r.insertId);

        res.status(201).json({ id: r.insertId, message: '평가 기간이 생성되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '기간 생성 중 오류가 발생했습니다.' });
    }
};

exports.updatePeriod = async (req, res) => {
    try {
        const { id } = req.params;
        const { title, status, self_due, leader_due, division_due, ceo_due, is_current } = req.body || {};

        const [rows] = await db.query('SELECT id FROM tb_eval_periods WHERE id = ?', [id]);
        if (!rows.length) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        const sets = [];
        const params = [];
        if (title !== undefined) { sets.push('title = ?'); params.push(title); }
        if (status !== undefined) { sets.push('status = ?'); params.push(status === 'closed' ? 'closed' : 'open'); }
        if (self_due !== undefined) { sets.push('self_due = ?'); params.push(self_due || null); }
        if (leader_due !== undefined) { sets.push('leader_due = ?'); params.push(leader_due || null); }
        if (division_due !== undefined) { sets.push('division_due = ?'); params.push(division_due || null); }
        if (ceo_due !== undefined) { sets.push('ceo_due = ?'); params.push(ceo_due || null); }

        if (!sets.length && is_current === undefined) {
            return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        }

        if (sets.length) {
            params.push(id);
            await db.query(`UPDATE tb_eval_periods SET ${sets.join(', ')} WHERE id = ?`, params);
        }

        if (toBool(is_current)) {
            await db.query('UPDATE tb_eval_periods SET is_current = 0');
            await db.query('UPDATE tb_eval_periods SET is_current = 1 WHERE id = ?', [id]);
        }

        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deletePeriod = async (req, res) => {
    try {
        const { id } = req.params;
        const [sheets] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_sheets WHERE period_id = ?', [id]);
        if (Number(sheets[0].c) > 0) {
            return res.status(409).json({ message: `평가서 ${sheets[0].c}건이 있어 삭제할 수 없습니다. 평가서를 먼저 삭제해 주세요.` });
        }
        await db.query('DELETE FROM tb_eval_periods WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 항목
 * ---------------------------------------------------------- */
exports.listItems = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        const [rows] = await db.query(
            `SELECT i.*, g.name AS group_name
               FROM tb_eval_items i
               LEFT JOIN tb_eval_item_groups g ON g.id = i.group_id
              WHERE i.period_id = ?
              ORDER BY g.sort_order, g.id, i.item_type, i.sort_order, i.id`,
            [periodId]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// group_id 정규화: 빈값/0/'null' → NULL(공통), 숫자 → 해당 유형이 이 기간 소속인지 확인 후 반환
async function normalizeGroupId(periodId, raw) {
    if (raw === undefined || raw === null || raw === '' || raw === 'null' || Number(raw) === 0) return null;
    const gid = Number(raw);
    if (!gid) return null;
    const [g] = await db.query(
        'SELECT id FROM tb_eval_item_groups WHERE id = ? AND period_id = ?',
        [gid, periodId]
    );
    if (!g.length) {
        const err = new Error('선택한 항목 유형을 찾을 수 없습니다.');
        err.status = 400;
        throw err;
    }
    return gid;
}

exports.createItem = async (req, res) => {
    try {
        const {
            period_id, name, item_type, guide, placeholder,
            max_score, weight, is_required, sort_order, group_id
        } = req.body || {};

        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        if (!name || !String(name).trim()) return res.status(400).json({ message: '항목명을 입력해 주세요.' });

        let gid = null;
        try { gid = await normalizeGroupId(period_id, group_id); }
        catch (e) { return res.status(e.status || 400).json({ message: e.message }); }

        const type = item_type === 'quant' ? 'quant' : 'qual';
        const [r] = await db.query(
            `INSERT INTO tb_eval_items
                (period_id, group_id, name, item_type, input_type, guide, placeholder, max_score, weight, is_required, sort_order)
             VALUES (?, ?, ?, ?, 'textarea', ?, ?, ?, ?, ?, ?)`,
            [
                period_id,
                gid,
                String(name).trim(),
                type,
                guide || null,
                placeholder || null,
                max_score === undefined || max_score === '' ? 100 : max_score,
                weight === undefined || weight === '' ? 1 : weight,
                is_required === undefined ? 1 : (toBool(is_required) ? 1 : 0),
                sort_order === undefined || sort_order === '' ? 0 : sort_order
            ]
        );
        res.status(201).json({ id: r.insertId, message: '항목이 추가되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '항목 추가 중 오류가 발생했습니다.' });
    }
};

exports.updateItem = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, item_type, guide, placeholder, max_score, weight, is_required, sort_order, is_active, group_id } = req.body || {};

        const [rows] = await db.query('SELECT id, period_id FROM tb_eval_items WHERE id = ?', [id]);
        if (!rows.length) return res.status(404).json({ message: '항목을 찾을 수 없습니다.' });

        const sets = [];
        const params = [];
        if (name !== undefined) {
            if (!String(name).trim()) return res.status(400).json({ message: '항목명을 입력해 주세요.' });
            sets.push('name = ?'); params.push(String(name).trim());
        }
        if (item_type !== undefined) { sets.push('item_type = ?'); params.push(item_type === 'quant' ? 'quant' : 'qual'); }
        if (guide !== undefined) { sets.push('guide = ?'); params.push(guide || null); }
        if (placeholder !== undefined) { sets.push('placeholder = ?'); params.push(placeholder || null); }
        if (max_score !== undefined) { sets.push('max_score = ?'); params.push(max_score === '' ? 100 : max_score); }
        if (weight !== undefined) { sets.push('weight = ?'); params.push(weight === '' ? 1 : weight); }
        if (is_required !== undefined) { sets.push('is_required = ?'); params.push(toBool(is_required) ? 1 : 0); }
        if (sort_order !== undefined) { sets.push('sort_order = ?'); params.push(sort_order === '' ? 0 : sort_order); }
        if (is_active !== undefined) { sets.push('is_active = ?'); params.push(toBool(is_active) ? 1 : 0); }
        if (group_id !== undefined) {
            let gid = null;
            try { gid = await normalizeGroupId(rows[0].period_id, group_id); }
            catch (e) { return res.status(e.status || 400).json({ message: e.message }); }
            sets.push('group_id = ?'); params.push(gid);
        }

        if (!sets.length) return res.status(400).json({ message: '수정할 내용이 없습니다.' });

        params.push(id);
        await db.query(`UPDATE tb_eval_items SET ${sets.join(', ')} WHERE id = ?`, params);
        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deleteItem = async (req, res) => {
    try {
        const { id } = req.params;
        const [ans] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_answers WHERE item_id = ?', [id]);
        if (Number(ans[0].c) > 0) {
            // 응답이 있으면 비활성화 처리
            await db.query('UPDATE tb_eval_items SET is_active = 0 WHERE id = ?', [id]);
            return res.json({ message: '이미 작성된 응답이 있어 비활성화 처리했습니다.', deactivated: true });
        }
        await db.query('DELETE FROM tb_eval_items WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 항목 엑셀 (템플릿 다운로드 / 업로드)
 *   엑셀의 '유형' 컬럼으로 유형별 항목을 한 번에 등록합니다.
 *   - 이미 있는 유형명이면 그 유형에 저장, 없으면 유형을 자동 생성
 *   - 유형이 비거나 "공통" 이면 공통 항목(group_id NULL)
 *   - 같은 기간 + 같은 유형 + 같은 항목명이 있으면 덮어쓰기(update)
 * ---------------------------------------------------------- */
const ITEM_EXCEL_HEADER = ['유형', '구분', '항목명', '안내문', '예시', '배점', '가중치', '필수', '순서', '사용'];

const ITEM_IMPORT_ALIASES = {
    group_name: ['유형', '항목유형', '항목 유형', '유형명', '평가유형'],
    item_type: ['구분', '종류', '평가구분'],
    name: ['항목명', '항목', '항목 이름', '항목명(라벨)', 'name'],
    guide: ['안내문', '안내', '설명', 'guide'],
    placeholder: ['예시', 'placeholder', '플레이스홀더'],
    max_score: ['배점', '최대점수', 'max score'],
    weight: ['가중치', 'weight'],
    is_required: ['필수', '필수여부', 'required'],
    sort_order: ['순서', '정렬', 'sort'],
    is_active: ['사용', '사용여부', '활성', 'active']
};

function normHeader(v) {
    return String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toLowerCase();
}

function parseExcelBool(v, dflt) {
    if (v === null || v === undefined) return dflt;
    const s = String(v).trim().toLowerCase();
    if (!s) return dflt;
    if (['y', 'yes', '1', 'true', '예', 'o', '사용', '필수'].includes(s)) return true;
    if (['n', 'no', '0', 'false', '아니오', '미사용', 'x'].includes(s)) return false;
    return dflt;
}

// 템플릿 다운로드
exports.downloadItemsTemplate = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const periodId = req.query.period_id;
        let groups = [];
        if (periodId) {
            try { groups = await loadGroups(periodId); } catch (e) { groups = []; }
        }

        const ws = xlsx.utils.aoa_to_sheet([ITEM_EXCEL_HEADER]);
        ws['!cols'] = [
            { wch: 16 }, { wch: 10 }, { wch: 44 }, { wch: 50 }, { wch: 40 },
            { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 8 }
        ];

        const guideRows = [
            ['평가 항목 엑셀 업로드 안내'],
            [],
            ['1. "평가항목" 시트의 2행부터 한 줄에 항목 1건씩 입력합니다. (1행 머리글은 변경하지 마세요)'],
            ['2. 유형: 기술부서 / 사업부서 / 임원용 등. 이미 등록된 유형명이면 그 유형에 저장되고, 없으면 새 유형을 자동 생성합니다.'],
            ['3. 유형을 비우거나 "공통"으로 입력하면 모든 대상자에게 적용되는 공통 항목이 됩니다.'],
            ['4. 구분: 정성 / 정량  (비우면 정성)'],
            ['5. 필수 / 사용: Y 또는 N  (비우면 각각 Y)'],
            ['6. 배점(기본 100), 가중치(기본 1), 순서(비우면 입력 순서대로)'],
            ['7. 같은 기간에 같은 유형·같은 항목명이 이미 있으면 새로 만들지 않고 내용을 덮어씁니다.'],
            [],
            ['[현재 등록된 평가 항목 유형]']
        ];
        if (groups.length) {
            groups.forEach((g) => guideRows.push([g.name, g.description || '']));
        } else {
            guideRows.push(['(등록된 유형 없음)']);
        }

        const wsGuide = xlsx.utils.aoa_to_sheet(guideRows);
        wsGuide['!cols'] = [{ wch: 110 }, { wch: 30 }];

        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, '평가항목');
        xlsx.utils.book_append_sheet(wb, wsGuide, '안내');

        const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        const fileName = '평가항목_템플릿.xlsx';

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="eval_items_template.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`
        );
        res.send(buf);
    } catch (err) {
        console.error('[eval] 항목 템플릿 오류:', err.code || err.message);
        res.status(500).json({ message: '템플릿 생성 중 오류가 발생했습니다.' });
    }
};

// 업로드 미들웨어 (메모리 버퍼 사용 → 임시 파일을 남기지 않음)
const evalExcelMulter = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (/\.(xlsx|xls)$/i.test(file.originalname || '')) return cb(null, true);
        const e = new Error('엑셀 파일(.xlsx, .xls)만 업로드할 수 있습니다.');
        e.status = 400;
        return cb(e);
    }
});

exports.uploadItemExcel = (req, res, next) => {
    evalExcelMulter.single('file')(req, res, (err) => {
        if (!err) return next();
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : (err.status || 400);
        const msg = err.code === 'LIMIT_FILE_SIZE'
            ? '파일 크기가 5MB를 초과했습니다.'
            : (err.message || '파일 업로드 중 오류가 발생했습니다.');
        return res.status(status).json({ message: msg });
    });
};

// 엑셀 업로드 → 유형별 평가 항목 자동 등록
exports.importItemsExcel = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ message: '업로드할 엑셀 파일을 선택해 주세요.' });
        }

        const periodId = Number((req.body && req.body.period_id) || req.query.period_id);
        if (!periodId) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const [periodRows] = await db.query('SELECT id FROM tb_eval_periods WHERE id = ?', [periodId]);
        if (!periodRows.length) return res.status(404).json({ message: '평가 기간을 찾을 수 없습니다.' });

        let wb;
        try {
            wb = xlsx.read(req.file.buffer, { type: 'buffer' });
        } catch (e) {
            return res.status(400).json({ message: '엑셀 파일을 읽지 못했습니다. 파일이 손상되었거나 엑셀 형식이 아닙니다.' });
        }

        // 시트 선택: 이름에 '항목' 이 포함된 시트 우선, 없으면 첫 시트
        const sheetName = wb.SheetNames.find((n) => String(n).includes('항목')) || wb.SheetNames[0];
        const sheet = sheetName ? wb.Sheets[sheetName] : null;
        if (!sheet) return res.status(400).json({ message: '엑셀 시트를 찾을 수 없습니다.' });

        const rows = xlsx.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
        if (!rows.length) return res.status(400).json({ message: '엑셀 시트가 비어 있습니다.' });

        // 머리글 행 찾기 (앞 10행 안에서 '항목명' 컬럼이 있는 행)
        const nameHeaders = ITEM_IMPORT_ALIASES.name.map(normHeader);
        let headerIdx = -1;
        for (let i = 0; i < Math.min(rows.length, 10); i++) {
            const r = rows[i] || [];
            if (r.some((c) => nameHeaders.includes(normHeader(c)))) { headerIdx = i; break; }
        }
        if (headerIdx < 0) {
            return res.status(400).json({ message: "머리글(항목명) 행을 찾을 수 없습니다. 템플릿 양식을 사용해 주세요." });
        }

        const headerRow = rows[headerIdx] || [];
        const colIdx = {};
        Object.keys(ITEM_IMPORT_ALIASES).forEach((key) => {
            const set = ITEM_IMPORT_ALIASES[key].map(normHeader);
            const idx = headerRow.findIndex((c) => set.includes(normHeader(c)));
            if (idx >= 0) colIdx[key] = idx;
        });
        if (colIdx.name === undefined) {
            return res.status(400).json({ message: "'항목명' 컬럼이 필요합니다." });
        }

        const cell = (row, key) => {
            const i = colIdx[key];
            if (i === undefined) return '';
            const v = row[i];
            return v === null || v === undefined ? '' : String(v).trim();
        };

        // 기존 유형/항목 로드
        const groups = await loadGroups(periodId);
        const groupByName = {};
        groups.forEach((g) => { groupByName[String(g.name).trim().toLowerCase()] = g; });
        let nextGroupSort = groups.reduce((m, g) => Math.max(m, Number(g.sort_order) || 0), 0) + 1;

        const [existingItems] = await db.query('SELECT * FROM tb_eval_items WHERE period_id = ?', [periodId]);

        const conn = await db.getConnection();
        let created = 0;
        let updated = 0;
        let groupsCreated = 0;
        let skipped = 0;
        const errors = [];

        try {
            await conn.beginTransaction();

            const dataRows = rows.slice(headerIdx + 1);
            for (let i = 0; i < dataRows.length; i++) {
                const row = dataRows[i] || [];
                const excelRowNo = headerIdx + 1 + i + 1;
                const name = cell(row, 'name');
                if (!name) { skipped += 1; continue; }
                if (nameHeaders.includes(normHeader(name))) { skipped += 1; continue; } // 반복 머리글 행

                // 유형 (없으면 자동 생성)
                const gname = cell(row, 'group_name');
                let groupId = null;
                if (gname && gname !== '공통' && gname !== '-') {
                    const gkey = gname.toLowerCase();
                    let g = groupByName[gkey];
                    if (!g) {
                        const [ir] = await conn.query(
                            `INSERT INTO tb_eval_item_groups (period_id, name, description, sort_order, is_active)
                             VALUES (?, ?, ?, ?, 1)`,
                            [periodId, gname, '엑셀 업로드로 생성', nextGroupSort++]
                        );
                        g = { id: ir.insertId, name: gname };
                        groupByName[gkey] = g;
                        groupsCreated += 1;
                    }
                    groupId = Number(g.id);
                }

                const typeRaw = cell(row, 'item_type').toLowerCase();
                const itemType = (typeRaw === 'quant' || typeRaw.includes('정량')) ? 'quant' : 'qual';
                const guide = cell(row, 'guide') || null;
                const placeholder = cell(row, 'placeholder') || null;

                let maxScore = cell(row, 'max_score') === '' ? 100 : Number(cell(row, 'max_score'));
                let weight = cell(row, 'weight') === '' ? 1 : Number(cell(row, 'weight'));
                if (!Number.isFinite(maxScore) || maxScore <= 0) maxScore = 100;
                if (!Number.isFinite(weight) || weight <= 0) weight = 1;
                const sortRaw = cell(row, 'sort_order');
                const sortOrder = sortRaw === '' ? (i + 1) : (Number(sortRaw) || (i + 1));
                const isRequired = parseExcelBool(cell(row, 'is_required'), true) ? 1 : 0;
                const isActive = parseExcelBool(cell(row, 'is_active'), true) ? 1 : 0;

                const dup = existingItems.find((it) =>
                    String(it.name).trim().toLowerCase() === name.toLowerCase() &&
                    Number(it.group_id || 0) === Number(groupId || 0)
                );

                if (dup) {
                    await conn.query(
                        `UPDATE tb_eval_items
                            SET item_type = ?, guide = ?, placeholder = ?, max_score = ?, weight = ?,
                                is_required = ?, sort_order = ?, is_active = ?
                          WHERE id = ?`,
                        [itemType, guide, placeholder, maxScore, weight, isRequired, sortOrder, isActive, dup.id]
                    );
                    dup.item_type = itemType;
                    dup.guide = guide;
                    dup.placeholder = placeholder;
                    dup.max_score = maxScore;
                    dup.weight = weight;
                    dup.is_required = isRequired;
                    dup.sort_order = sortOrder;
                    dup.is_active = isActive;
                    updated += 1;
                } else {
                    const [ir] = await conn.query(
                        `INSERT INTO tb_eval_items
                            (period_id, group_id, name, item_type, input_type, guide, placeholder,
                             max_score, weight, is_required, sort_order, is_active)
                         VALUES (?, ?, ?, ?, 'textarea', ?, ?, ?, ?, ?, ?, ?)`,
                        [periodId, groupId, name, itemType, guide, placeholder, maxScore, weight, isRequired, sortOrder, isActive]
                    );
                    existingItems.push({ id: ir.insertId, name, group_id: groupId });
                    created += 1;
                }
            }

            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }

        const parts = [];
        if (groupsCreated) parts.push(`새 유형 ${groupsCreated}개 생성`);
        parts.push(`항목 ${created}건 추가`);
        if (updated) parts.push(`${updated}건 갱신`);

        res.json({
            message: `엑셀 업로드 완료: ${parts.join(', ')}`,
            created,
            updated,
            groupsCreated,
            skipped,
            errors
        });
    } catch (err) {
        console.error('[eval] 항목 엑셀 업로드 오류:', err.code || err.message);
        res.status(500).json({ message: '엑셀 업로드 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 항목 유형 (tb_eval_item_groups)
 *   기술부서 / 사업부서 / 임원용 등 항목 묶음
 * ---------------------------------------------------------- */
exports.listGroups = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        const [rows] = await db.query(
            `SELECT g.*,
                    (SELECT COUNT(*) FROM tb_eval_items i WHERE i.group_id = g.id AND i.is_active = 1) AS item_count,
                    (SELECT COUNT(*) FROM tb_eval_group_maps m WHERE m.group_id = g.id) AS map_count
               FROM tb_eval_item_groups g
              WHERE g.period_id = ?
              ORDER BY g.sort_order, g.id`,
            [periodId]
        );
        res.json(rows);
    } catch (err) {
        console.error('[eval] 유형 목록 오류:', err.code || err.message);
        res.status(500).json({ message: err.message });
    }
};

exports.createGroup = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const { period_id, name, description, sort_order } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        if (!name || !String(name).trim()) return res.status(400).json({ message: '유형명을 입력해 주세요.' });

        const [dup] = await db.query(
            'SELECT id FROM tb_eval_item_groups WHERE period_id = ? AND name = ?',
            [period_id, String(name).trim()]
        );
        if (dup.length) return res.status(409).json({ message: '같은 이름의 유형이 이미 있습니다.' });

        const [r] = await db.query(
            `INSERT INTO tb_eval_item_groups (period_id, name, description, sort_order, is_active)
             VALUES (?, ?, ?, ?, 1)`,
            [period_id, String(name).trim(), description || null,
             sort_order === undefined || sort_order === '' ? 0 : sort_order]
        );
        res.status(201).json({ id: r.insertId, message: '평가 항목 유형이 추가되었습니다.' });
    } catch (err) {
        console.error('[eval] 유형 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '유형 추가 중 오류가 발생했습니다.' });
    }
};

exports.updateGroup = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const { id } = req.params;
        const { name, description, sort_order, is_active } = req.body || {};

        const [rows] = await db.query('SELECT * FROM tb_eval_item_groups WHERE id = ?', [id]);
        if (!rows.length) return res.status(404).json({ message: '유형을 찾을 수 없습니다.' });

        const sets = [];
        const params = [];
        if (name !== undefined) {
            if (!String(name).trim()) return res.status(400).json({ message: '유형명을 입력해 주세요.' });
            const [dup] = await db.query(
                'SELECT id FROM tb_eval_item_groups WHERE period_id = ? AND name = ? AND id <> ?',
                [rows[0].period_id, String(name).trim(), id]
            );
            if (dup.length) return res.status(409).json({ message: '같은 이름의 유형이 이미 있습니다.' });
            sets.push('name = ?'); params.push(String(name).trim());
        }
        if (description !== undefined) { sets.push('description = ?'); params.push(description || null); }
        if (sort_order !== undefined) { sets.push('sort_order = ?'); params.push(sort_order === '' ? 0 : sort_order); }
        if (is_active !== undefined) { sets.push('is_active = ?'); params.push(toBool(is_active) ? 1 : 0); }

        if (!sets.length) return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        params.push(id);
        await db.query(`UPDATE tb_eval_item_groups SET ${sets.join(', ')} WHERE id = ?`, params);
        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 유형 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deleteGroup = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const { id } = req.params;

        // 유형에 속한 항목은 공통(group_id = NULL)으로 되돌린 뒤 유형 삭제
        const [items] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_items WHERE group_id = ?', [id]);
        await db.query('UPDATE tb_eval_items SET group_id = NULL WHERE group_id = ?', [id]);
        await db.query('DELETE FROM tb_eval_item_groups WHERE id = ?', [id]);

        res.json({
            message: Number(items[0].c) > 0
                ? `유형이 삭제되었습니다. 해당 유형의 항목 ${items[0].c}건은 공통 항목으로 변경되었습니다.`
                : '유형이 삭제되었습니다.'
        });
    } catch (err) {
        console.error('[eval] 유형 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 소속/직책별 항목 유형 매핑 (tb_eval_group_maps)
 *   map_type: 'department' | 'level' | 'user'
 *  - 한 대상자에 대해 user > level > department 순으로 우선 적용
 * ---------------------------------------------------------- */
exports.listMaps = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        res.json(await loadMaps(periodId));
    } catch (err) {
        console.error('[eval] 매핑 목록 오류:', err.code || err.message);
        res.status(500).json({ message: err.message });
    }
};

// 매핑 저장: 단건 upsert (group_id 를 비우거나 0 이면 해당 매핑 해제)
exports.saveMap = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const { period_id, map_type, target_id, group_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        if (!['department', 'level', 'user'].includes(map_type)) {
            return res.status(400).json({ message: '매핑 유형이 올바르지 않습니다.' });
        }
        if (target_id === undefined || target_id === '' || target_id === null) {
            return res.status(400).json({ message: '매핑 대상이 올바르지 않습니다.' });
        }

        if (group_id === undefined || group_id === '' || group_id === null || Number(group_id) === 0) {
            await db.query(
                'DELETE FROM tb_eval_group_maps WHERE period_id = ? AND map_type = ? AND target_id = ?',
                [period_id, map_type, target_id]
            );
            return res.json({ message: '매핑이 해제되었습니다.' });
        }

        const [g] = await db.query(
            'SELECT id FROM tb_eval_item_groups WHERE id = ? AND period_id = ?',
            [group_id, period_id]
        );
        if (!g.length) return res.status(404).json({ message: '해당 기간의 평가 항목 유형을 찾을 수 없습니다.' });

        await db.query(
            `INSERT INTO tb_eval_group_maps (period_id, map_type, target_id, group_id)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE group_id = VALUES(group_id)`,
            [period_id, map_type, target_id, group_id]
        );
        res.json({ message: '매핑이 저장되었습니다.' });
    } catch (err) {
        console.error('[eval] 매핑 저장 오류:', err.code || err.message);
        res.status(500).json({ message: '매핑 저장 중 오류가 발생했습니다.' });
    }
};

// 매핑 일괄 저장: { period_id, maps: [{map_type, target_id, group_id}, ...] }
exports.saveMaps = async (req, res) => {
    try {
        if (req.session.user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const { period_id, maps } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        if (!Array.isArray(maps)) return res.status(400).json({ message: '저장할 매핑이 없습니다.' });

        let saved = 0;
        let removed = 0;
        for (const m of maps) {
            if (!m || !['department', 'level', 'user'].includes(m.map_type)) continue;
            if (m.target_id === undefined || m.target_id === '' || m.target_id === null) continue;
            if (!m.group_id || Number(m.group_id) === 0) {
                const [r] = await db.query(
                    'DELETE FROM tb_eval_group_maps WHERE period_id = ? AND map_type = ? AND target_id = ?',
                    [period_id, m.map_type, m.target_id]
                );
                removed += r.affectedRows || 0;
                continue;
            }
            await db.query(
                `INSERT INTO tb_eval_group_maps (period_id, map_type, target_id, group_id)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE group_id = VALUES(group_id)`,
                [period_id, m.map_type, m.target_id, m.group_id]
            );
            saved += 1;
        }
        res.json({ message: `매핑 ${saved}건 저장, ${removed}건 해제되었습니다.`, saved, removed });
    } catch (err) {
        console.error('[eval] 매핑 일괄 저장 오류:', err.code || err.message);
        res.status(500).json({ message: '매핑 저장 중 오류가 발생했습니다.' });
    }
};

// 매핑 UI용 부서 목록
exports.listDepartments = async (req, res) => {
    try {
        const [rows] = await db.query('SELECT id, text FROM tb_dept ORDER BY id');
        res.json(rows);
    } catch (err) {
        console.error('[eval] 부서 목록 오류:', err.code || err.message);
        res.status(500).json({ message: err.message });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 역할
 * ---------------------------------------------------------- */
// 평가 역할은 기간(연도)별로 분리된다. period_id 가 없으면 전체 기간 반환(하위 호환)
exports.listRoles = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        const hasPeriod = periodId !== undefined && periodId !== null && periodId !== '' && Number(periodId) > 0;
        const [rows] = await db.query(
            `SELECT r.*, u.name, u.email, d.text AS dept_name
               FROM tb_eval_roles r
               JOIN tb_user u ON u.id = r.user_id
               LEFT JOIN tb_dept d ON d.id = r.department_id
              ${hasPeriod ? 'WHERE r.period_id = ?' : ''}
              ORDER BY FIELD(r.eval_role, 'ceo', 'division_head', 'team_leader'), u.name`,
            hasPeriod ? [periodId] : []
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.createRole = async (req, res) => {
    try {
        const { user_id, eval_role, department_id, period_id } = req.body || {};
        if (!user_id) return res.status(400).json({ message: '대상 사용자를 선택해 주세요.' });
        if (!['team_leader', 'division_head', 'ceo'].includes(eval_role)) {
            return res.status(400).json({ message: '평가 역할이 올바르지 않습니다.' });
        }

        // 역할은 기간별로 분리 저장한다 (없으면 현재 기간)
        let pid = Number(period_id) || null;
        if (!pid) {
            const [p] = await db.query(
                'SELECT id FROM tb_eval_periods ORDER BY is_current DESC, year DESC LIMIT 1'
            );
            pid = p.length ? p[0].id : null;
        }
        if (!pid) return res.status(400).json({ message: '평가 기간을 먼저 생성해 주세요.' });

        await db.query(
            `INSERT INTO tb_eval_roles (period_id, user_id, eval_role, department_id)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE department_id = VALUES(department_id)`,
            [pid, user_id, eval_role, department_id || null]
        );
        res.status(201).json({ message: '평가 역할이 지정되었습니다.' });
    } catch (err) {
        console.error('[eval] 역할 지정 오류:', err.code || err.message);
        res.status(500).json({ message: '역할 지정 중 오류가 발생했습니다.' });
    }
};

exports.deleteRole = async (req, res) => {
    try {
        await db.query('DELETE FROM tb_eval_roles WHERE id = ?', [req.params.id]);
        res.json({ message: '해제되었습니다.' });
    } catch (err) {
        console.error('[eval] 역할 해제 오류:', err.code || err.message);
        res.status(500).json({ message: '해제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 사용자/부서 목록 (관리자 UI용)
 * ---------------------------------------------------------- */
// period_id 가 주어지면 해당 기간의 평가 역할 기준으로 eval_level 계산 (25년/26년 분리)
exports.listUsers = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        const hasPeriod = periodId !== undefined && periodId !== null && periodId !== '' && Number(periodId) > 0;
        const [rows] = await db.query(
            `SELECT u.id, u.name, u.email, u.role, u.department_id, d.text AS dept_name,
                    COALESCE((
                        SELECT MAX(CASE r.eval_role
                                     WHEN 'ceo' THEN 4
                                     WHEN 'division_head' THEN 3
                                     WHEN 'team_leader' THEN 2
                                     ELSE 1 END)
                          FROM tb_eval_roles r
                         WHERE r.user_id = u.id ${hasPeriod ? 'AND r.period_id = ?' : ''}
                    ), 1) AS eval_level
               FROM tb_user u
               LEFT JOIN tb_dept d ON d.id = u.department_id
              WHERE u.is_resigned = 0
              ORDER BY d.text, u.name`,
            hasPeriod ? [periodId] : []
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

/* ------------------------------------------------------------
 * 관리자: 기본 평가항목 일괄 등록 (예시 템플릿)
 * ---------------------------------------------------------- */
const DEFAULT_ITEM_TEMPLATE = [
    {
        name: '① 해당 연도 주요 업무 및 성과',
        item_type: 'qual',
        guide: '올해 수행한 주요 업무와 그 성과를 구체적으로 작성해 주세요. 수치/기간 등 객관적 근거를 포함하면 좋습니다.',
        placeholder: '예) OO시스템 재구축 프로젝트 PM 수행 (2025.03~2025.09)\n- 일정 준수율 100%, 장애 0건\n- 월 평균 12건 → 3건으로 CS 감소',
        weight: 2, max_score: 100, sort_order: 1
    },
    {
        name: '② 업무 수행 과정의 어려움 및 개선 의견',
        item_type: 'qual',
        guide: '업무를 진행하며 겪은 어려움과 이를 해결한 방법, 조직/프로세스 개선 의견을 작성해 주세요.',
        placeholder: '예) 타 팀과의 요구사항 조율에 시간이 많이 소요됨\n- 개선안: 주간 정기 협의체 신설 제안',
        weight: 1, max_score: 100, sort_order: 2
    },
    {
        name: '③ 차년도 업무 목표 및 역량 개발 계획',
        item_type: 'qual',
        guide: '다음 연도에 달성하고자 하는 업무 목표와 개인 역량 개발 계획을 작성해 주세요.',
        placeholder: '예) 목표: OO시스템 안정화 및 자동화율 60% 달성\n- 역량: 클라우드 아키텍처 자격 취득 예정',
        weight: 1, max_score: 100, sort_order: 3
    },
    {
        name: '정량 목표 달성률',
        item_type: 'quant',
        guide: '연초 설정한 정량 목표(KPI)의 달성률을 점수로 평가합니다. 담당자/평가자가 점수를 입력합니다.',
        placeholder: '정량 목표 및 달성 근거를 간단히 기재',
        weight: 3, max_score: 100, sort_order: 4
    }
];

exports.createDefaultItems = async (req, res) => {
    try {
        const { period_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const [cnt] = await db.query(
            'SELECT COUNT(*) AS c FROM tb_eval_items WHERE period_id = ?',
            [period_id]
        );
        if (Number(cnt[0].c) > 0) {
            return res.status(409).json({ message: '이미 등록된 평가항목이 있습니다. 기존 항목을 삭제한 뒤 다시 시도해 주세요.' });
        }

        let created = 0;
        for (const it of DEFAULT_ITEM_TEMPLATE) {
            await db.query(
                `INSERT INTO tb_eval_items
                    (period_id, name, item_type, input_type, guide, placeholder, max_score, weight, is_required, sort_order)
                 VALUES (?, ?, ?, 'textarea', ?, ?, ?, ?, 1, ?)`,
                [period_id, it.name, it.item_type, it.guide, it.placeholder, it.max_score, it.weight, it.sort_order]
            );
            created += 1;
        }

        res.status(201).json({ message: `기본 평가항목 ${created}건이 등록되었습니다.`, created });
    } catch (err) {
        console.error('[eval] 기본항목 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '기본 항목 등록 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자: 평가서 생성 (일괄 / 개별)
 *   - 평가 역할(팀장/본부장/대표)과 평가 레벨은 '기간(연도)별' 로 분리된다.
 *   - 기간별 역할이 하나도 없으면 기간 무관(레거시 전역 역할)으로 폴백한다.
 * ---------------------------------------------------------- */

/* ------------------------------------------------------------
 * 조직도(tb_dept) 계층 정보
 *   - tb_dept.parent_id 가 있으면 조직 트리로 보고, 자기 부서 → 상위 조직 순으로 계보를 만든다.
 *   - parent_id 컬럼이 없는 DB(구버전/단순 테이블)에서는 자기 부서 1단계로만 동작한다.
 * ---------------------------------------------------------- */
async function loadOrgContext() {
    let cols = new Set();
    try {
        const [c] = await db.query(
            `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'tb_dept'`
        );
        cols = new Set(c.map((x) => String(x.COLUMN_NAME).toLowerCase()));
    } catch (err) {
        cols = new Set();
    }

    let depts = [];
    if (cols.has('parent_id')) {
        try {
            const [rows] = await db.query('SELECT id, text, parent_id FROM tb_dept ORDER BY id');
            depts = rows;
        } catch (err) {
            depts = [];
        }
    }
    if (!depts.length) {
        try {
            const [rows] = await db.query('SELECT id, text FROM tb_dept ORDER BY id');
            depts = rows;
        } catch (err) {
            depts = [];
        }
    }

    const byId = {};
    const parentOf = {};
    depts.forEach((d) => {
        byId[d.id] = d;
        parentOf[d.id] = (d.parent_id === undefined || d.parent_id === null || d.parent_id === 0)
            ? null
            : Number(d.parent_id);
    });

    // 자기 부서 → 상위 조직 순 (최대 6단계, 순환 참조 방지)
    const lineage = (deptId, maxDepth = 6) => {
        const out = [];
        let cur = (deptId === null || deptId === undefined || deptId === '') ? null : Number(deptId);
        const seen = new Set();
        let guard = 0;
        while (cur && !seen.has(cur) && guard < maxDepth) {
            out.push(cur);
            seen.add(cur);
            const p = parentOf[cur];
            cur = p === null || p === undefined ? null : Number(p);
            guard += 1;
        }
        return out;
    };

    return { depts, byId, parentOf, lineage, hasParent: cols.has('parent_id') };
}

// 기간별 평가 역할 기준 정보 로드
async function loadRoleContext(periodId) {
    // 해당 기간의 역할 (period_id 기준)
    let [roles] = await db.query(
        `SELECT r.eval_role, r.user_id, r.department_id, u.name, u.department_id AS user_dept
           FROM tb_eval_roles r JOIN tb_user u ON u.id = r.user_id
          WHERE r.period_id = ?`,
        [periodId]
    );
    let scoped = roles.length > 0;
    if (!scoped) {
        // 해당 기간에 역할이 없으면 '기간 미지정(레거시)' 역할만 폴백한다.
        // (다른 연도의 역할을 끌어오면 25년/26년 평가 기준이 섞이므로 period_id IS NULL 로 제한)
        [roles] = await db.query(
            `SELECT r.eval_role, r.user_id, r.department_id, u.name, u.department_id AS user_dept
               FROM tb_eval_roles r JOIN tb_user u ON u.id = r.user_id
              WHERE r.period_id IS NULL`
        );
    }

    const org = await loadOrgContext();
    const ceo = roles.find((r) => r.eval_role === 'ceo');

    // 역할이 담당하는 부서(스코프)
    //   - tb_eval_roles.department_id 가 있으면 그 부서
    //   - 없으면 역할을 맡은 사람의 소속 부서(u.department_id)
    //   - 같은 부서에 같은 역할이 여러 명이면 department_id 를 명시한 역할을 우선
    const ordered = roles.slice().sort((a, b) => {
        const ax = a.department_id ? 0 : 1;
        const bx = b.department_id ? 0 : 1;
        if (ax !== bx) return ax - bx;
        return Number(a.user_id) - Number(b.user_id);
    });

    const leaderByDept = {};
    const divisionByDept = {};
    ordered.forEach((r) => {
        const dept = r.department_id ? Number(r.department_id) : (r.user_dept ? Number(r.user_dept) : null);
        if (!dept) return;
        if (r.eval_role === 'team_leader' && !leaderByDept[dept]) leaderByDept[dept] = r.user_id;
        if (r.eval_role === 'division_head' && !divisionByDept[dept]) divisionByDept[dept] = r.user_id;
    });

    const levelOf = (uid) => {
        if (roles.some((r) => r.user_id === uid && r.eval_role === 'ceo')) return 4;
        if (roles.some((r) => r.user_id === uid && r.eval_role === 'division_head')) return 3;
        if (roles.some((r) => r.user_id === uid && r.eval_role === 'team_leader')) return 2;
        return 1;
    };
    const isCeo = (uid) => roles.some((r) => r.user_id === uid && r.eval_role === 'ceo');

    return { roles, ceo, leaderByDept, divisionByDept, levelOf, isCeo, scoped, org };
}

// 조직도 계보에서 가장 가까운 평가자 찾기
//   - 자기 부서 → 상위 조직(본부 등) 순으로 팀장/본부장을 찾는다.
//   - 다른 조직(형제 부서/다른 본부)의 본부장은 끌어오지 않는다.
//     (예: 사업부서 팀원에게 기술본부 본부장이 배정되던 문제 해소)
function findNearestRole(map, lineage) {
    if (!map || !lineage) return null;
    for (let i = 0; i < lineage.length; i += 1) {
        const hit = map[lineage[i]];
        if (hit) return hit;
    }
    return null;
}

// 대상자 1명에 대한 평가자(팀장/본부장/대표) 자동 배정
function resolveEvaluators(u, level, ctx) {
    const org = ctx.org || { lineage: (d) => (d ? [Number(d)] : []) };
    const lineage = org.lineage(u && u.department_id ? u.department_id : null);
    const fix = (v) => (v === null || v === undefined ? null : v);
    const selfId = u ? u.id : null;
    const selfFix = (v) => (v === selfId ? null : v);

    return {
        leader: level === 1 ? fix(selfFix(findNearestRole(ctx.leaderByDept, lineage))) : null,
        division: level <= 2 ? fix(selfFix(findNearestRole(ctx.divisionByDept, lineage))) : null,
        ceo: level <= 3 ? fix(selfFix((ctx.ceo ? ctx.ceo.user_id : null) === selfId ? null : (ctx.ceo ? ctx.ceo.user_id : null))) : null
    };
}

// 평가 단계가 "내 조직 범위" 안의 대상자인지 판단 (평가 대상 목록 정제용)
//   - 대표이사 단계는 전 직원이 범위
//   - 팀장/본부장 단계는 조직도 계보(self dept → 상위 조직)에서 가장 가까운 평가자가 나여야 한다
//     → 예전 전사 공통 폴백(divisionAny)으로 잘못 배정된 다른 조직 인원이 섞여 보이던 문제 해결
//   - 역할에 부서 정보가 하나도 없으면(스코프 미설정) 범위 판단을 건너뛴다 (기존 동작 유지)
function stageInOrgScope(sheet, stage, userId, roleCtx) {
    if (stage === 'ceo') return true;
    if (stage !== 'leader' && stage !== 'division') return false;

    const org = roleCtx && roleCtx.org;
    const map = stage === 'leader' ? roleCtx.leaderByDept : roleCtx.divisionByDept;
    if (!org || !map || !Object.keys(map).length) return true;

    const deptId = sheet.evaluatee_dept_id !== undefined && sheet.evaluatee_dept_id !== null
        ? sheet.evaluatee_dept_id
        : sheet.department_id;
    const lineage = org.lineage(deptId);
    const hit = findNearestRole(map, lineage);
    if (!hit) return false;
    return Number(hit) === Number(userId);
}

// 대상자 1명에 대한 평가서 생성 (이미 있으면 null)
async function createSheetForUser(periodId, u, ctx) {
    const level = ctx.levelOf(u.id);
    const ev = resolveEvaluators(u, level, ctx);
    const leaderId = ev.leader;
    const divisionId = ev.division;
    const ceoId = ev.ceo;

    // 자기 자신은 평가자가 될 수 없음
    const selfFix = (v) => (v === u.id ? null : v);

    const sheet = {
        evaluatee_id: u.id,
        leader_id: selfFix(leaderId),
        division_id: selfFix(divisionId),
        ceo_id: selfFix(ceoId)
    };
    const chain = buildChain(level, sheet);

    let deptName = null;
    if (u.department_id) {
        const [d] = await db.query('SELECT text FROM tb_dept WHERE id = ?', [u.department_id]);
        deptName = d.length ? d[0].text : null;
    }

    const [r] = await db.query(
        `INSERT INTO tb_eval_sheets
            (period_id, evaluatee_id, department_id, eval_level, evaluatee_name, dept_name,
             leader_id, division_id, ceo_id, stages, submitted_stages, current_stage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
        [
            periodId, u.id, u.department_id || null, level, u.name, deptName,
            sheet.leader_id, sheet.division_id, sheet.ceo_id,
            chain.join(','), chain[0] || 'self'
        ]
    );
    return r.insertId;
}

exports.generateSheets = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const { period_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const period = await loadPeriod(period_id);
        if (!period) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        const ctx = await loadRoleContext(period_id);

        const [users] = await db.query(
            'SELECT id, name, role, department_id FROM tb_user WHERE is_resigned = 0 ORDER BY name'
        );

        let created = 0;
        let skipped = 0;
        let excluded = 0;

        for (const u of users) {
            // 평가 대상 제외 조건은 '대표이사' 뿐이다 (퇴사자는 조회에서 제외됨)
            if (ctx.isCeo(u.id)) { excluded += 1; continue; }

            const [existing] = await db.query(
                'SELECT id FROM tb_eval_sheets WHERE period_id = ? AND evaluatee_id = ?',
                [period_id, u.id]
            );
            if (existing.length) { skipped += 1; continue; }

            await createSheetForUser(period_id, u, ctx);
            created += 1;
        }

        await ensureGrades(period_id);

        res.json({
            message: `평가서 ${created}건 생성, ${skipped}건 기존 유지`
                + (excluded ? ` (대표이사 ${excluded}명 제외)` : ''),
            created,
            skipped,
            excluded
        });
    } catch (err) {
        console.error('[eval] 평가서 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '평가서 생성 중 오류가 발생했습니다.' });
    }
};

// 관리자: 개별 평가서 생성 — { period_id, user_id }
exports.generateSingleSheet = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const { period_id, user_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        const targetId = Number(user_id);
        if (!targetId) return res.status(400).json({ message: '평가 대상을 선택해 주세요.' });

        const period = await loadPeriod(period_id);
        if (!period) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        const [users] = await db.query(
            'SELECT id, name, role, department_id FROM tb_user WHERE id = ? AND is_resigned = 0',
            [targetId]
        );
        if (!users.length) {
            return res.status(404).json({ message: '대상자를 찾을 수 없거나 퇴사자입니다.' });
        }
        const target = users[0];

        const ctx = await loadRoleContext(period_id);
        if (ctx.isCeo(target.id)) {
            return res.status(400).json({ message: '대표이사는 평가 대상에서 제외됩니다.' });
        }

        const [existing] = await db.query(
            'SELECT id FROM tb_eval_sheets WHERE period_id = ? AND evaluatee_id = ?',
            [period_id, target.id]
        );
        if (existing.length) {
            return res.status(409).json({
                message: `${target.name} 평가서가 이미 있습니다. (id: ${existing[0].id})`,
                sheetId: existing[0].id
            });
        }

        const sheetId = await createSheetForUser(period_id, target, ctx);
        await ensureGrades(period_id);

        res.status(201).json({
            message: `${target.name} 평가서를 생성했습니다.`,
            sheetId,
            userId: target.id
        });
    } catch (err) {
        console.error('[eval] 개별 평가서 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '평가서 생성 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자: 등급표 조회/수정
 * ---------------------------------------------------------- */
exports.listGrades = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        res.json(await loadGrades(periodId));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.updateGrade = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, min_score, max_score, color } = req.body || {};
        const sets = [];
        const params = [];
        if (name !== undefined) { sets.push('name = ?'); params.push(name); }
        if (min_score !== undefined) { sets.push('min_score = ?'); params.push(min_score); }
        if (max_score !== undefined) { sets.push('max_score = ?'); params.push(max_score); }
        if (color !== undefined) { sets.push('color = ?'); params.push(color || null); }
        if (!sets.length) return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        params.push(id);
        await db.query(`UPDATE tb_eval_grades SET ${sets.join(', ')} WHERE id = ?`, params);
        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 등급 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

// 관리자: 확정 취소 (재진행)
exports.reopenSheet = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const sheet = await loadSheet(req.params.id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);
        const reopenFrom = req.body && req.body.stage;

        let newDone = done;
        if (reopenFrom && chain.includes(reopenFrom)) {
            const idx = chain.indexOf(reopenFrom);
            newDone = chain.slice(0, idx);
        } else {
            newDone = chain.slice(0, Math.max(0, chain.length - 1));
        }
        const next = chain.find((st) => !newDone.includes(st)) || chain[0];

        await db.query(
            `UPDATE tb_eval_sheets
                SET submitted_stages = ?, current_stage = ?, status = 'in_progress',
                    final_total = NULL, final_grade = NULL
              WHERE id = ?`,
            [newDone.join(','), next, sheet.id]
        );

        res.json({ message: '재진행 상태로 되돌렸습니다.' });
    } catch (err) {
        console.error('[eval] 확정 취소 오류:', err.code || err.message);
        res.status(500).json({ message: '처리 중 오류가 발생했습니다.' });
    }
};
